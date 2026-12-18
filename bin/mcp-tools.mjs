import { randomUUID as taskUUID } from 'node:crypto';
import { TASK_PATH, taskActions } from '../lib/task-api.js';
import { AWAIT_DEFAULT_MS, AWAIT_MAX_MS, DELIVERY_MODES, deliveryView, normalizeDelivery } from '../lib/task-delivery.js';
import { observeTask } from '../lib/task-observer.js';
import { QUALITY_PROFILES } from '../lib/task-quality.js';
import { visualBriefSchema, visualExecutionInput } from '../lib/visual-brief.js';
import { panelTool } from './mcp-apps.mjs';
import { MAX_TIMEOUT_MS, authHint, describeNetworkError, requestDsh, snippet } from './mcp-http.mjs';
import { InvalidParams, requireObject } from './mcp-rpc.mjs';

const TOOL_EXECUTE = 'dsh_execute';
const TOOL_STATUS = 'dsh_status';
const TOOL_ANSWER = 'dsh_answer';
const MAX_TASK_CHARS = 20000;

export function createToolService(config, taskCard, { version, log }) {
  // schema 取「最保守形态」：不写 additionalProperties:false、不写 minLength/maxLength。
  // 原因：Codex 会把 MCP 的 inputSchema 转成自己的工具 schema；部分客户端在 strict 模式下
  // 要求 properties 全集必填 + additionalProperties:false，带可选参数的工具一旦被那样解释
  // 就会直接把合法调用判成非法。约束改在服务端做（下面 validateXxx），模型侧只看 description。
  const TOOLS = [
    {
      name: TOOL_EXECUTE,
      description: [
        '让 DSH（DeepSeek Harness）本机实际执行一个任务，并返回它的最终回答。',
        'DSH 跑的是一个真实会话：能读写工作目录里的文件、执行命令，动作发生在用户本机。',
        '旧同步契约最多10分钟且到期会取消。新任务用 dsh_task_submit，需要在对话等结果时传 delivery=wait。',
        '返回的是 DSH 的最终 assistant 文本；失败时以 isError 返回可读原因（超时、连接失败、401 等）。',
        '默认每次新建会话；传 sessionId 可复用同一 DSH 会话继续追问（保留上下文）。',
        '如果返回 needsInput=true，说明 DSH 在等待用户回答：把 question 原样呈现给用户，然后调用 dsh_answer 回答同一会话。',
        `task 最长 ${MAX_TASK_CHARS} 字符；timeoutMs 上限 ${MAX_TIMEOUT_MS}。`,
      ].join(''),
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: `交给 DSH 执行的任务描述（自然语言，含必要的验收标准/约束）。必填，最长 ${MAX_TASK_CHARS} 字符。`,
          },
          sessionId: {
            type: 'string',
            description: '要复用的已有 DSH 执行会话 ID（由之前的 dsh_execute 返回）。省略则新建会话；同一会话不能并发执行。',
          },
          cwd: {
            type: 'string',
            description: 'DSH 会话的工作目录（绝对路径）。省略则由 DSH 侧决定（通常是它当前的工作目录）。',
          },
          timeoutMs: {
            type: 'integer',
            description: `本次执行预算（毫秒），默认取服务端配置（${config.timeoutMs}）。会被裁剪到 1000~${MAX_TIMEOUT_MS}。`,
          },
          reasoningEffort: {
            type: 'string',
            description:
              '思考强度（可选，精确 ID）。仅当你在用户配置的执行政策中看到 effortMode=adaptive 且该值属于 allowedEfforts 时才可传；其余模式会明确拒绝。可用值以 dsh_status 返回的 policy.reasoningEfforts 为准，不得猜测。',
          },
          reason: {
            type: 'string',
            description: '可选：一句话说明为什么选择这个强度（会记入执行台账，最长 500 字符）。',
          },
        },
        required: ['task'],
      },
    },
    {
      name: TOOL_ANSWER,
      description:
        '回答 DSH 执行会话提出的问题并继续执行。仅用于 dsh_execute 返回 needsInput=true 的同一 sessionId 和本次 question.requestId；answers 必须覆盖 question.questions 里的每个问题 id。返回继续执行后的最终回答，或下一次 needsInput。',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '处于等待回答状态的 DSH 执行会话 ID。' },
          requestId: { type: 'string', description: '本次 question.requestId，必须精确匹配最新提问，不能使用上次的标识。' },
          timeoutMs: { type: 'integer', description: '回答后继续执行的预算，1000~600000 毫秒；人类等待时间不占本预算。' },
          answers: {
            type: 'array',
            description: '每个问题一项；selected 用候选 label，或用 custom 自由文本。',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '问题 id（来自 question.questions[].id）。' },
                selected: { type: 'array', items: { type: 'string' }, description: '选中的候选项 label；单选用一个。' },
                custom: { type: 'string', description: '自由文本回答（单选的 Other，或多选的补充）。' },
              },
              required: ['id'],
            },
          },
        },
        required: ['sessionId', 'requestId', 'answers'],
      },
    },
    {
      name: TOOL_STATUS,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      description:
        '检查 DSH 反向桥端点是否可达、鉴权是否通过，并返回 DSH 侧的版本/状态信息。只读，不执行任何任务。返回值里的 policy 说明当前执行模型政策：modelMode、effortMode、可用 model，以及 reasoningEfforts（该模型支持的精确思考档位 ID）与 allowedEfforts（用户授权你选择的档位）。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ];

  function validateExecuteArgs(raw) {
    const args = requireObject(raw, 'arguments');
    const task = args.task;
    if (typeof task !== 'string') {
      throw new InvalidParams(`参数 task 必填且必须是字符串，收到 ${task === undefined ? 'undefined' : typeof task}`);
    }
    const trimmed = task.trim();
    if (!trimmed) throw new InvalidParams('参数 task 不能为空字符串');
    if (trimmed.length > MAX_TASK_CHARS) {
      throw new InvalidParams(`参数 task 过长：${trimmed.length} 字符，上限 ${MAX_TASK_CHARS}`);
    }
    let sessionId;
    if (args.sessionId !== undefined && args.sessionId !== null) {
      if (typeof args.sessionId !== 'string' || args.sessionId.trim() === '') throw new InvalidParams('参数 sessionId 必须是非空字符串');
      sessionId = args.sessionId.trim();
    }
    let cwd;
    if (args.cwd !== undefined && args.cwd !== null) {
      if (typeof args.cwd !== 'string') throw new InvalidParams(`参数 cwd 必须是字符串，收到 ${typeof args.cwd}`);
      const value = args.cwd.trim();
      if (value) cwd = value;
    }
    let timeoutMs;
    if (args.timeoutMs !== undefined && args.timeoutMs !== null) {
      const value = Number(args.timeoutMs);
      if (!Number.isFinite(value) || value <= 0) {
        throw new InvalidParams(`参数 timeoutMs 必须是正数（毫秒），收到 ${JSON.stringify(args.timeoutMs)}`);
      }
      timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(value)));
    }
    let reasoningEffort;
    if (args.reasoningEffort !== undefined && args.reasoningEffort !== null) {
      if (typeof args.reasoningEffort !== 'string') throw new InvalidParams(`参数 reasoningEffort 必须是字符串，收到 ${typeof args.reasoningEffort}`);
      const value = args.reasoningEffort.trim();
      if (!value || value !== args.reasoningEffort) throw new InvalidParams('参数 reasoningEffort 必须是非空、无首尾空白的精确强度 ID');
      reasoningEffort = value;
    }
    let reason;
    if (args.reason !== undefined && args.reason !== null) {
      if (typeof args.reason !== 'string') throw new InvalidParams(`参数 reason 必须是字符串，收到 ${typeof args.reason}`);
      // Plain single-line text: the ledger stores it, so no control characters.
      if (args.reason.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(args.reason)) {
        throw new InvalidParams('参数 reason 必须是不超过 500 字符的纯文本（不含控制字符）');
      }
      reason = args.reason;
    }
    return { task: trimmed, cwd, timeoutMs, reasoningEffort, reason, sessionId };
  }

  function validateAnswerArgs(raw) {
    const args = requireObject(raw, 'arguments');
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) throw new InvalidParams('参数 sessionId 必填且必须是非空字符串');
    const requestId = typeof args.requestId === 'string' ? args.requestId : '';
    if (!requestId.trim() || requestId.trim() !== requestId) throw new InvalidParams('requestId 必填，请重连 MCP 并传最新 question.requestId');
    const timeoutMs = args.timeoutMs ?? config.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) throw new InvalidParams('timeoutMs 必须是 1000~600000 的整数');
    const seen = new Set();
    if (!Array.isArray(args.answers) || args.answers.length === 0) throw new InvalidParams('参数 answers 必须是非空数组');
    const answers = [];
    for (const item of args.answers) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new InvalidParams('answers 的每一项必须是对象');
      const id = typeof item.id === 'string' ? item.id : '';
      if (!id) throw new InvalidParams('answers 的每一项都需要字符串 id');
      if (seen.has(id)) throw new InvalidParams('问题 id 不能重复');
      seen.add(id);
      if (item.selected !== undefined && (!Array.isArray(item.selected) || item.selected.some(label => typeof label !== 'string' || !label))) throw new InvalidParams('selected 必须为有效 label 字符串数组');
      if (item.custom !== undefined && typeof item.custom !== 'string') throw new InvalidParams('custom 必须是字符串');
      const selected = item.selected ?? [];
      if (new Set(selected).size !== selected.length) throw new InvalidParams('选项不能重复');
      const custom = item.custom?.trim() ? item.custom : undefined;
      answers.push({ id, selected, ...(custom === undefined ? {} : { custom }) });
    }
    return { sessionId, requestId, answers, timeoutMs };
  }

  function validateStatusArgs(raw) {
    // dsh_status 没有参数；客户端常传 {} 或直接省略，两者都接受。
    const args = requireObject(raw, 'arguments');
    const keys = Object.keys(args);
    if (keys.length > 0) throw new InvalidParams(`dsh_status 不接受参数，收到 ${JSON.stringify(keys)}`);
    return {};
  }

  const taskCalls = new Map();
  const field = (type, description) => ({type, ...(description ? {description}: {})});
  const expectedRunIdSchema = field('string', '可选：预期当前 activeRunId；不匹配时拒绝操作，避免旧任务卡误伤新运行。');
  const tuningSchema={type:'object',properties:{modelMode:field('string','manual或auto；auto与显式provider/model冲突'),effortMode:field('string','manual或auto；auto与显式reasoningEffort冲突'),timeoutMode:field('string','manual或auto；auto与显式timeoutMs冲突'),taskClass:field('string','历史分组的小写类别ID，如backend-change'),objective:field('string','quality/speed/balanced；根据用户模型池标签选取，不猜测模型名称')} ,additionalProperties:false};
  const qualityProfileSchema={type:'string',enum:QUALITY_PROFILES,description:'可选交付要求：visual用于视觉/动画，implementation用于代码实现；保留用户限制，不授权测试或额外模型调用。'};
  const workflowNodeSchema={type:'object',properties:{id:field('string'),goal:field('string'),dependsOn:{type:'array',items:{type:'string'}},writePaths:{type:'array',items:{type:'string'},description:'仓库内明确文件或目录，不支持通配符；只读节点使用空数组。'},plan:field('string'),acceptance:{type:'array',items:{type:'string'}},qualityProfile:qualityProfileSchema,verificationProfile:field('string')},required:['id','goal','writePaths'],additionalProperties:false};
  const taskSchemas = {
    submit: [{executionMode:{type:'string',enum:['direct','planned','reviewed'],description:'默认direct直接执行；planned使用调用方已有计划；reviewed执行后调用Codex审查。不要为简单任务扩展需求。'},provider:field('string','与model成对；必须属于用户授权候选'),model:field('string'),reasoningEffort:field('string','精确档位ID，如max；仅用户允许且模型支持时可选，不能总是省略而声称自动调优'),reason:field('string','解释模型/档位选择，最多500字符'),tuning:tuningSchema,goal:field('string'),plan:field('string','必要的一次性制作/实现说明；视觉任务可用planned保留构图、比例和动作方案，不需要先遍历项目。'),acceptance:{type:'array',items:{type:'string'},description:'交付要求，与是否运行测试分开；不要因不测试而省略主体、动作、行为等要求。'},qualityProfile:qualityProfileSchema,cwd:field('string'),idempotencyKey:field('string'),timeoutMs:field('integer','后台总预算，默认30分钟，宿主可配置，硬上限2小时；不是本次HTTP等待时间。'),verificationProfile:field('string'),review:field('boolean')},['goal','idempotencyKey']],
    get: [{taskId:field('string')},['taskId']],
    list: [{cursor:field('integer'),limit:field('integer'),rootsOnly:field('boolean','只列出独立任务与协作父任务；子任务通过父任务查看。')},[]],
    events: [{taskId:field('string'),cursor:field('integer')},['taskId']],
    wait: [{taskId:field('string'),runId:field('string'),afterRevision:field('integer'),until:{type:'string',enum:['change','actionable']},waitMs:field('integer','0~25000，默认10000；兼容短等待，到期不取消后台任务。')},['taskId']],
    await: [{taskId:field('string'),runId:field('string'),waitMs:field('integer','0~600000，默认600000；只等完成、问题、审批或对账，普通进度不返回。客户端工具超时须大于waitMs+10000；不支持长等待时显式使用55000。')},['taskId']],
    answer: [{taskId:field('string'),runId:field('string'),requestId:field('string'),answers:{type:'array',items:{type:'object'}}},['taskId','runId','requestId','answers']],
    cancel: [{taskId:field('string'),runId:expectedRunIdSchema},['taskId']],
    reconcile: [{taskId:field('string'),runId:expectedRunIdSchema},['taskId']],
    retry: [{taskId:field('string'),idempotencyKey:field('string'),goal:field('string')},['taskId','idempotencyKey']],
    repair_node:[{taskId:field('string'),nodeId:field('string'),idempotencyKey:field('string'),goal:field('string','可选的精确修复目标，不改变节点范围和依赖。')},['taskId','nodeId','idempotencyKey']],
    maintenance_status: [{},[]], maintenance_begin: [{},[]], maintenance_end: [{token:field('string')},['token']],
  };
  taskSchemas.orchestrate=[{goal:field('string'),cwd:field('string','Git仓库根目录；执行者工作区由程序隔离，不传外部cwd。'),idempotencyKey:field('string'),nodes:{type:'array',items:workflowNodeSchema,description:'一次规划1至12个节点，依赖无环；并行节点的修改范围不得重叠。'},timeoutMs:field('integer','整个协作任务共享的总时限，默认30分钟，包含准备、等待和验收，不随修复续期。'),parallelism:field('integer','1或2，默认2'),maxRepairs:field('integer','整个父任务最多0至2轮修复，默认1'),maxModelCalls:field('integer','DSH观测调用数上限，默认40；在用量事件返回后实施，不是服务商硬限额。'),maxObservedTokens:field('integer','可选已观测token预算；未知费用不推算。'),verificationProfile:field('string'),review:field('boolean','集成后才额外调用一次Codex审查；不对每个节点重复审查。'),provider:field('string'),model:field('string'),reasoningEffort:field('string'),reason:field('string'),tuning:tuningSchema},['goal','idempotencyKey','nodes']];
  taskSchemas.preview=[{...taskSchemas.submit[0]},[]];
  delete taskSchemas.preview[0].idempotencyKey;
  const submissionActions = new Set(['submit', 'orchestrate']);
  const continuationActions = new Set(['answer', 'reconcile']);
  const coreTools = new Set([TOOL_STATUS, 'dsh_task_submit', 'dsh_task_get', 'dsh_task_answer', 'dsh_task_cancel', 'dsh_task_reconcile', 'dsh_task_retry']);

  const workbench = 'DSH → Codex → 任务 → 按编号打开';
  const terminalTaskStates = new Set(['SUCCEEDED', 'REVIEW_REQUIRED', 'FAILED', 'CANCELLED', 'LEGACY']);
  const actionableTaskStates = new Set(['WAITING_INPUT', 'WAITING_APPROVAL', 'WORKFLOW_PAUSED', 'RECONCILING']);
  const submissionResultWaitMs = 585000;
  const handoffs = new Map();

  function taskReceipt(task, delivery) {
    let next = 'return-receipt';
    if (terminalTaskStates.has(task.state)) next = 'deliver-result';
    else if (delivery === 'background' && taskCard.enabled) next = 'show-task-card';
    return {
      taskId: task.taskId, activeRunId: task.activeRunId, state: task.state,
      handoff: { delivery, workbench, accepted: true, next },
    };
  }

  function rememberHandoff(task, delivery) {
    const previous = handoffs.get(task.taskId);
    const record = previous?.receipt.activeRunId === task.activeRunId ? previous : { observing: false };
    record.receipt = taskReceipt(task, delivery);
    handoffs.delete(task.taskId);
    handoffs.set(task.taskId, record);
    if (handoffs.size > 500) handoffs.delete(handoffs.keys().next().value);
    return record;
  }

  function shouldContinueWait(explicitDelivery, handoff) {
    return explicitDelivery !== undefined ? explicitDelivery === 'wait' : handoff?.receipt.handoff.delivery === 'wait';
  }

  function stopObserving(receipt, reason, message, summary) {
    const content = {
      reason, ...receipt,
      handoff: { ...receipt.handoff, next: 'return-receipt' },
      message,
    };
    return taskDeliveryResult(content, { ...summary, ...content });
  }

  for (const action of submissionActions) {
    taskSchemas[action][0].delivery = {
      type: 'string', enum: DELIVERY_MODES, default: config.defaultDelivery,
      description: 'background 立即返回回执，支持 MCP Apps 时显示任务卡。wait 在同一次调用内等到结果、需要处理或等待结束。',
    };
  }
  for (const action of continuationActions) {
    taskSchemas[action][0].delivery = {
      type: 'string', enum: DELIVERY_MODES,
      description: '可选：background 立即返回快照，wait 沿用同调用等待；省略时沿用原任务交办方式。',
    };
  }
  taskSchemas.submit[0].visualBrief = visualBriefSchema;
  workflowNodeSchema.properties.visualBrief = visualBriefSchema;
  const taskDescriptions = {
    orchestrate:'提交依赖图，由 DSH 隔离执行。delivery=wait 在本次调用内等候父任务汇总。',
    repair_node:'父协作任务暂停时，只修复指定失败节点。需要稳定幂等键；复用原工作区和会话，受整个父任务修复次数、原deadline及当前授权约束。',
    preview:'只读调优预览，不创建Task/会话，不预留预算；查看授权模型、档位选择与历史依据，提交时会重新解析。',
    submit:'异步交办给 DSH。background 立即返回回执，支持 MCP Apps 时自动显示任务卡。用户明确要求在对话中等结果时使用 delivery=wait。使用原幂等键恢复未知回执。',
    await:'兼容旧客户端的长等待接口。新任务需要在提交时等待，请使用 delivery=wait。',
    wait:'兼容旧客户端的短等待接口。新任务需要在提交时等待，请使用 delivery=wait。',
    answer:'回答当前问题并继续同一 Run。省略 delivery 时遵循原任务回执。',
    maintenance_begin:'维护前关闭新任务准入并排空既有任务。忙返回409和维护凭据，保持draining；绝不取消任务。只有ready才可更新。',
    maintenance_end:'凭维护token恢复任务准入；不要在更新中途释放。',
  };
  for(const action of taskActions) {
    const [properties,required]=taskSchemas[action];
    properties.detail={type:'string',enum:['summary','full'],description:'默认summary精简交付；完整任务与审计按需full。'};
    const readOnly=['preview','get','list','events','wait','await','maintenance_status'].includes(action);
    TOOLS.push({name:'dsh_task_'+action,description:taskDescriptions[action] ?? ('持久化任务 '+action+'；取消必须等待停止证据，对账不重派原任务。'),annotations:{readOnlyHint:readOnly,destructiveHint:!readOnly,openWorldHint:!readOnly},inputSchema:{type:'object',properties,required,additionalProperties:false}});
  }

  function taskDeliveryResult(content, cardContent = content) {
    return taskCard.enabled ? taskCard.result(cardContent, content) : toTextResult(JSON.stringify(content));
  }
  // Client-side observation is deliberately absent from taskActions/HTTP dispatch.
  // It can work with an existing host that already supports the await route.
  TOOLS.push({name:'dsh_task_observe',description:'兼容旧客户端的分段等待接口。新任务需要在提交时等待，请使用 delivery=wait。',annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},inputSchema:{type:'object',properties:{taskId:field('string'),runId:field('string'),observationMs:field('integer','默认600000。'),requestWaitMs:field('integer','默认55000，HTTP续等由程序处理。'),detail:{type:'string',enum:['summary','full']}},required:['taskId'],additionalProperties:false}});

  async function waitForDsh(options, signal) {
    return observeTask({...options,signal},async(wait,waitSignal)=>{
      const reply=await callTask('await',{...wait,detail:'full'},waitSignal);
      if(reply.isError)throw Object.assign(new Error('observe-http-failed'),{reply});
      return JSON.parse(reply.content[0].text);
    });
  }

  async function returnDshResult(handoff, initial, detail, signal) {
    const { receipt } = handoff;
    const { taskId, activeRunId } = receipt;
    const waitHandoff = { ...receipt.handoff, delivery: 'wait' };
    const deliver = (task, observation) => {
      receipt.state = task.state;
      const next = terminalTaskStates.has(task.state) ? 'deliver-result' : 'handle-action';
      const delivery = { handoff: { ...waitHandoff, next }, ...(observation ? { observation } : {}) };
      const summary = deliveryView('get', task);
      const content = detail === 'full' ? { ...task, ...delivery } : { ...summary, ...delivery };
      return taskDeliveryResult(content, { ...summary, ...delivery });
    };
    let latest = initial;
    const stop = (reason, message) => stopObserving({ ...receipt, handoff: waitHandoff }, reason, message, deliveryView('get', latest));
    if (terminalTaskStates.has(initial.state) || actionableTaskStates.has(initial.state)) return deliver(initial);
    if (handoff.observing) {
      return stop('observation-already-started', '继续等待已有工具调用，或按编号查看工作台。');
    }
    handoff.observing = true;
    try {
      const result = await waitForDsh({taskId,runId:activeRunId,observationMs:submissionResultWaitMs},signal);
      const {task} = result;
      if (result.reason === 'run-changed' || !terminalTaskStates.has(task.state) && !actionableTaskStates.has(task.state)) {
        if (task.activeRunId === activeRunId) { latest = task; receipt.state = task.state; }
        return stop(result.reason, '本次交付窗口已结束。可按编号在工作台查看任务。');
      }
      return deliver(task, result.observation);
    } catch {
      const reason = signal?.aborted ? 'observation-interrupted' : 'observation-unavailable';
      return stop(reason, '交付等待中断。DSH 保留原任务，可在工作台查看。');
    } finally {
      handoff.observing = false;
    }
  }

  async function callObserve(args,signal) {
    const input=requireObject(args??{},'arguments');
    if(Object.keys(input).some(k=>!['taskId','runId','observationMs','requestWaitMs','detail'].includes(k)))throw new InvalidParams('未知观察字段。');
    const {detail='summary',...options}=input;
    if(!['summary','full'].includes(detail))throw new InvalidParams('detail必须summary/full');
    try {
      const result=await waitForDsh(options,signal);
      const view=deliveryView('await',result,detail);
      return toTextResult(JSON.stringify({...view,observation:result.observation}));
    }catch(error){
      if(signal?.aborted)throw error;
      return error.reply??errorResult(String(error.message));
    }
  }
  async function callTask(action,args,signal) {
    const {detail='summary',...requested}=requireObject(args??{},'arguments');
    let input=requested;
    if(!['summary','full'].includes(detail))throw new InvalidParams('detail必须summary/full');
    const submission = submissionActions.has(action);
    const continuation = continuationActions.has(action);
    const explicitDelivery = normalizeDelivery(input.delivery);
    if (Object.hasOwn(input, 'delivery') && (!(submission || continuation) || explicitDelivery === undefined)) {
      throw new InvalidParams('delivery 仅用于提交、回答或对账，可选 background 或 wait。');
    }
    delete input.delivery;
    delete input.waitRequest;
    try {
      if(action==='submit')input=visualExecutionInput(input);
      if(action==='orchestrate'&&Array.isArray(input.nodes)) {
        input.nodes=input.nodes.map(node=>visualExecutionInput(node));
      }
    } catch(error) {
      throw new InvalidParams(error.message);
    }
    if(action==='wait' && input.waitMs !== undefined && (!Number.isInteger(input.waitMs)||input.waitMs<0||input.waitMs>25000))throw new InvalidParams('waitMs 必须是0~25000整数');
    if(action==='await' && input.waitMs !== undefined && (!Number.isInteger(input.waitMs)||input.waitMs<0||input.waitMs>AWAIT_MAX_MS))throw new InvalidParams('waitMs 必须是0~600000整数');
    const transportMs=action==='await'?(input.waitMs??AWAIT_DEFAULT_MS)+10000:action==='wait'?(input.waitMs??10000)+10000:['cancel','reconcile'].includes(action)?25000:10000;
    let reply;
    try { reply=await requestDsh(config, {route:TASK_PATH,method:'POST',body:{...input,action},timeoutMs:transportMs,signal}); }
    catch(error) {
      if(signal?.aborted)throw error;
      return errorResult(`任务${action}连接失败：${describeNetworkError(error)}。已接纳的后台任务不会因本次连接失败而取消；保留原taskId或幂等键查询，勿重新派发。`);
    }
    const {response,parsed}=reply;
    if(response.status<200||response.status>=300||parsed.json?.ok!==true||!Object.hasOwn(parsed.json,'value'))return errorResult(failureDetail(parsed.json,'任务请求失败')+(parsed.json?.maintenance?'\n'+JSON.stringify({maintenance:parsed.json.maintenance}):''));
    const task = parsed.json.value;
    const view = deliveryView(action,task,detail);
    if (submission && view?.taskId && view.activeRunId) {
      const delivery = explicitDelivery ?? config.defaultDelivery;
      const handoff = rememberHandoff(view, delivery);
      if (delivery === 'wait') return returnDshResult(handoff, task, detail, signal);
      const summary = detail === 'full' ? deliveryView(action, task) : view;
      return taskDeliveryResult(detail === 'full' ? view : handoff.receipt, { ...summary, ...handoff.receipt });
    } else if ((continuation || ['retry', 'repair_node'].includes(action)) && view?.taskId && view.activeRunId) {
      const previous = handoffs.get(view.taskId);
      const handoff = previous?.receipt.activeRunId === view.activeRunId ? previous : undefined;
      if (handoff) handoff.receipt.state = view.state;
      if (continuation && shouldContinueWait(explicitDelivery, handoff)) {
        return returnDshResult(handoff ?? rememberHandoff(view, 'background'), task, detail, signal);
      }
      if (previous && !handoff) rememberHandoff(view, 'background');
    }
    return toTextResult(JSON.stringify(view));
  }

  // ── 工具实现 ───────────────────────────────────────────────────────────────
  function toTextResult(text, extra) {
    const result = { content: [{ type: 'text', text: String(text ?? '') }] };
    if (extra) result.content.push({ type: 'text', text: extra });
    return result;
  }

  function errorResult(message, extra) {
    const result = { content: [{ type: 'text', text: String(message ?? '') }], isError: true };
    if (extra) result.content.push({ type: 'text', text: extra });
    return result;
  }

  function invalidResponse(parsed, kind) {
    const data = parsed.json;
    if (!data || Array.isArray(data) || typeof data !== 'object' || data.ok !== true) return true;
    if (kind === 'status') return !Number.isInteger(data.pid) || !Number.isFinite(data.sessions);
    if (typeof data.sessionId !== 'string' || !data.sessionId) return true;
    if (data.needsInput === true) return typeof data.question?.requestId !== 'string' || !Array.isArray(data.question.questions) || !data.question.questions.length;
    return typeof data.text !== 'string' || data.stopReason !== 'completed';
  }
  function failureDetail(data, fallback) {
    return snippet(data?.message ?? data?.error ?? fallback) + (data?.sessionId ? '\n[dsh] sessionId=' + data.sessionId + ' stopReason=' + (data.stopReason ?? 'unknown') : '');
  }

  async function callExecute(args) {
    const { task, cwd, timeoutMs, reasoningEffort, reason, sessionId, clientCallId } = args;
    const budget = timeoutMs ?? config.timeoutMs;
    const body = { task, ...(clientCallId ? {clientCallId}: {}) };
    if (cwd) body.cwd = cwd;
    body.timeoutMs = budget;
    if (sessionId) body.sessionId = sessionId;
    if (reasoningEffort) body.reasoningEffort = reasoningEffort;
    if (reason) body.reason = reason;
    const started = Date.now();
    try {
      const { response, parsed, url, tokenInfo } = await requestDsh(config, {
        route: '/api/dsh-codex-bridge.v3.execute',
        method: 'POST',
        body,
        timeoutMs: budget + 10000,
      });
      const elapsedMs = Date.now() - started;

      if (response.status === 401) {
        return errorResult(
          [
            `HTTP 401 Unauthorized：DSH 拒绝了 bearer token（POST ${url}）。`,
            authHint(config, tokenInfo),
            '排查顺序：① 先调 dsh_status 看是否同样 401；② 是否同时开着多个 DSH 实例/窗口（发现文件只保留最后挂载者）；③ 删除 token 文件后重启 DSH 会重新生成；④ 在 DSH 里重载插件后重连 Codex 插件。',
          ].join('\n')
        );
      }
      if (response.status === 404) {
        return errorResult(
          [
            `HTTP 404：DSH 上没有这个路由（POST ${url}）。`,
            '说明 DSH 侧的执行入口还没注册/未启用（dsh-exec 路由），不是 token 问题。',
          ].join('\n')
        );
      }
      if (response.status < 200 || response.status >= 300) {
        // The host sends a human-readable `message` alongside the stable code.
        const detail = failureDetail(parsed.json, response.text);
        return errorResult(`HTTP ${response.status}：${detail}（POST ${url}，${elapsedMs}ms）`);
      }
      if (parsed.invalid) {
        return errorResult(
          [
            `DSH 返回了非 JSON 响应（POST ${url}，${elapsedMs}ms，status ${response.status}）。`,
            `响应片段: ${snippet(response.text)}`,
            '常见原因：--url 指到了别的 HTTP 服务（例如 DSH Web GUI 的页面路由）或代理返回了 HTML。',
          ].join('\n')
        );
      }
      if (invalidResponse(parsed, 'execute')) return errorResult('DSH 执行响应无效或失败：' + failureDetail(parsed.json, '需要合法 JSON、ok:true 与完成/提问结构'));
      const data = parsed.json;
      if (data && typeof data === 'object' && data.ok === false) {
        return errorResult(`DSH 执行失败：${snippet(data.error ?? data.message ?? '(ok:false，未说明原因)')}`);
      }
      if (data && data.needsInput === true) {
        const questionText = JSON.stringify(data.question ?? { questions: [] }, null, 2);
        return toTextResult(
          [
            'DSH 执行会话正在等待你回答以下问题。',
            '请把 question 中的问题/选项原样呈现给用户；收到回答后调用 dsh_answer（同一 sessionId 和本次 question.requestId）继续执行。',
            questionText,
          ].join('\n\n'),
          '[dsh] sessionId=' + String(data.sessionId ?? '') + ' needsInput=true'
        );
      }
      if (typeof data?.text === 'string') {
        const meta = [];
        if (data.sessionId) meta.push(`sessionId=${data.sessionId}`);
        if (data.workspaceId) meta.push(`workspaceId=${data.workspaceId}`);
        if (Number.isFinite(Number(data.elapsedMs))) meta.push(`elapsedMs=${Number(data.elapsedMs)}`);
        else meta.push(`wallMs=${elapsedMs}`);
        if (data.stopReason) meta.push(`stopReason=${data.stopReason}`);
        const execution = data.execution;
        if (execution && typeof execution === 'object' && execution.selection) {
          const selection = execution.selection;
          meta.push(`model=${selection.provider}/${selection.model}`);
          meta.push(`effort=${selection.reasoningEffort ?? '(adapter-default)'}`);
          if (execution.effortSource) meta.push(`effortSource=${execution.effortSource}`);
          if (execution.policyRevision !== undefined) meta.push(`policyRevision=${execution.policyRevision}`);
        }
        return toTextResult(data.text, meta.length ? `[dsh] ${meta.join(' ')}` : undefined);
      }
      return toTextResult(JSON.stringify(data ?? { ok: true }, null, 2));
    } catch (error) {
      const elapsedMs = Date.now() - started;
      if (error?.code === 'DSH_NO_TOKEN') {
        return errorResult(`无法读取 DSH 访问令牌：${error.message}\n${error.tokenInfo?.hint ?? ''}`.trim());
      }
      return errorResult(`调用 DSH 执行入口失败（${elapsedMs}ms）：${describeNetworkError(error)}`);
    }
  }


  async function callAnswer(args) {
    const { sessionId, requestId, answers, timeoutMs, clientCallId } = args;
    const started = Date.now();
    try {
      const { response, parsed, url } = await requestDsh(config, {
        route: '/api/dsh-codex-bridge.v3.answer',
        method: 'POST',
        body: { sessionId, requestId, answers, timeoutMs, clientCallId },
        timeoutMs: timeoutMs + 10000,
      });
      const elapsedMs = Date.now() - started;
      if (response.status === 401) {
        return errorResult(['HTTP 401 Unauthorized：DSH 拒绝了 bearer token（POST ' + url + '）。', authHint(config, { ok: false, message: 'token 不被接受' }), '先调 dsh_status 对照；必要时重载插件后重连 Codex 插件。'].join('\n'));
      }
      if (response.status < 200 || response.status >= 300) {
        const detail = failureDetail(parsed.json, response.text);
        return errorResult('回答失败：HTTP ' + response.status + '：' + detail);
      }
      if (invalidResponse(parsed, 'answer')) return errorResult('DSH 回答响应无效或失败：' + failureDetail(parsed.json, '需要合法 JSON、ok:true 与完成/提问结构'));
      const data = parsed.json;
      if (data && data.needsInput === true) {
        const questionText = JSON.stringify(data.question ?? { questions: [] }, null, 2);
        return toTextResult(['DSH 又提出了新的问题：', questionText].join('\n\n'), '[dsh] sessionId=' + String(sessionId) + ' needsInput=true');
      }
      if (typeof data?.text === 'string') {
        const meta = ['sessionId=' + sessionId];
        if (Number.isFinite(Number(data.elapsedMs))) meta.push('elapsedMs=' + Number(data.elapsedMs));
        if (data.stopReason) meta.push('stopReason=' + data.stopReason);
        return toTextResult(data.text, '[dsh] ' + meta.join(' '));
      }
      return toTextResult(JSON.stringify(data ?? { ok: true }, null, 2));
    } catch (error) {
      if (error?.code === 'DSH_NO_TOKEN') return errorResult('无法读取 DSH 访问令牌：' + error.message);
      return errorResult('回答 DSH 提问失败（' + (Date.now() - started) + 'ms）：' + describeNetworkError(error));
    }
  }

  async function callStatus() {
    try {
      const { response, parsed, url, tokenInfo } = await requestDsh(config, {
        route: '/api/dsh-codex-bridge.v3.status',
        method: 'GET',
        body: undefined,
        // status 是探活：不该让模型为一个诊断调用等几分钟。
        timeoutMs: Math.min(config.timeoutMs, 10000),
      });
      if (response.status === 401) {
        return errorResult(
          [
            `HTTP 401 Unauthorized：DSH 在线，但 bearer token 不被接受（GET ${url}）。`,
            authHint(config, tokenInfo),
            '排查顺序：① 是否同时开着多个 DSH 实例/窗口（发现文件只保留最后挂载者）；② 删除 token 文件后重启 DSH 会重新生成；③ 在 DSH 里重载插件后重连 Codex 插件。',
          ].join('\n')
        );
      }
      if (response.status === 404) {
        return errorResult(
          [
            `HTTP 404：DSH 在线，但 /api/dsh-codex-bridge.v3.status 路由不存在（GET ${url}）。`,
            '说明 DSH 侧的插件路由还没注册/未启用。',
          ].join('\n')
        );
      }
      if (response.status < 200 || response.status >= 300) {
        return errorResult(`HTTP ${response.status}（GET ${url}）：${snippet(parsed.json?.error ?? response.text)}`);
      }
      if (parsed.invalid) {
        return errorResult(
          [
            `DSH 返回了非 JSON 响应（GET ${url}，status ${response.status}）。`,
            `响应片段: ${snippet(response.text)}`,
          ].join('\n')
        );
      }
      if (invalidResponse(parsed, 'status')) return errorResult('DSH 状态响应无效或失败：' + failureDetail(parsed.json, '需要合法 JSON、ok:true、pid 和 sessions'));
      const summary = {
        mcp: {
          version, toolProfile: config.toolProfile, defaultDelivery: config.defaultDelivery,
          taskCardSupported: taskCard.enabled, resultWaitMs: submissionResultWaitMs,
        },
        reachable: true,
        httpStatus: response.status,
        url,
        tokenSource: tokenInfo.source,
        dsh: parsed.json ?? {},
      };
      // 状态调用成功时**不是** isError：这是正常的连通性回答。
      return toTextResult(JSON.stringify(summary, null, 2));
    } catch (error) {
      if (error?.code === 'DSH_NO_TOKEN') {
        return errorResult(`DSH 状态未知：${error.message}\n${error.tokenInfo?.hint ?? ''}`.trim());
      }
      return errorResult(`DSH 状态请求失败：${describeNetworkError(error)}`);
    }
  }

  function list() {
    const visible = config.toolProfile === 'full' ? TOOLS : TOOLS.filter(tool => coreTools.has(tool.name));
    return taskCard.decorateTools(visible, tool => submissionActions.has(tool.name.slice(9)));
  }

  function cancel(requestId) {
    const target = taskCalls.get(requestId);
    if (target?.observer) target.observer.abort();
    else if (target) void callTask('cancel', target).catch(error => log('cancel request failed', error.code));
  }

  async function call(id, params, notify) {
    const p = requireObject(params, 'params');
    const name = p.name;
    if (typeof name !== 'string' || !name.trim()) {
      throw new InvalidParams('tools/call 缺少 name（必须是字符串）');
    }
    if (taskCard.enabled && name === panelTool.name) {
      const args = requireObject(p.arguments ?? {},'arguments');
      if (Object.keys(args).length !== 1 || typeof args.taskId !== 'string' || !args.taskId.trim()) {
        throw new InvalidParams('任务卡需要 taskId。');
      }
      const result = await callTask('get',args);
      if (result.isError) return result;
      const task = JSON.parse(result.content[0].text);
      if (!task?.taskId || !task.activeRunId) return errorResult('未找到可显示的任务。');
      return taskCard.result({ ...task, ...taskReceipt(task, 'background') });
    }
    if(name==='dsh_task_observe' || name.startsWith('dsh_task_') && taskActions.includes(name.slice(9))) {
      // Async answer/wait cancellation ends the client request only. Explicit
      // dsh_task_cancel is the sole way to cancel an admitted async task.
      const action=name.slice(9);
      const handoff = handoffs.get(p.arguments?.taskId);
      const explicitDelivery = normalizeDelivery(p.arguments?.delivery);
      const submitWait = submissionActions.has(action) && (explicitDelivery ?? config.defaultDelivery) === 'wait';
      const continueWait = continuationActions.has(action) && shouldContinueWait(explicitDelivery, handoff);
      const observer = submitWait || continueWait || ['observe', 'await', 'wait'].includes(action);
      const controller=observer?new AbortController():null;
      let heartbeat;
      if(controller)taskCalls.set(id,{observer:controller});
      if(observer && action!=='wait' && ['string','number'].includes(typeof p._meta?.progressToken)) {
        let ticks=0;
        heartbeat = setInterval(() => notify('notifications/progress', {
          progressToken: p._meta.progressToken, progress: ++ticks, message: '等待DSH任务完成；后台任务继续运行。',
        }), 20000);
        heartbeat.unref?.();
      }
      try {
        const signal = controller?.signal;
        return await (action === 'observe' ? callObserve(p.arguments, signal) : callTask(action, p.arguments, signal));
      }
      catch(error) {
        if (!controller?.signal.aborted) throw error;
        if (handoff) {
          return stopObserving(handoff.receipt, 'observation-interrupted', '工具等待已结束。DSH 后台继续，请回报工作台入口。');
        }
        return errorResult('本次等待已取消；后台DSH任务继续。');
      } finally {
        clearInterval(heartbeat);
        if (controller) taskCalls.delete(id);
      }
    }
    if (name === TOOL_EXECUTE || name === TOOL_ANSWER) {
      const clientCallId = taskUUID();
      taskCalls.set(id, { clientCallId });
      try {
        if (name === TOOL_EXECUTE) return await callExecute({ ...validateExecuteArgs(p.arguments), clientCallId });
        return await callAnswer({ ...validateAnswerArgs(p.arguments), clientCallId });
      } finally {
        taskCalls.delete(id);
      }
    }
    if (name === TOOL_STATUS) {
      validateStatusArgs(p.arguments);
      return callStatus();
    }
    throw new InvalidParams(`未知工具: ${name}，请通过 tools/list 查看已公开的工具。`);
  }

  return { list, call, cancel };
}
