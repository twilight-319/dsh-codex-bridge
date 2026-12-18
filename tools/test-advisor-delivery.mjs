import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createAdvisorBudget, nativeAdvisorScope, readConsultationMetrics } from '../lib/advisor-budget.js'
import { gatherFiles } from '../lib/context.js'

const root = await mkdtemp(join(tmpdir(), 'bridge-advisor-'))
const priorProfile = process.env.USERPROFILE
const priorHome = process.env.HOME
process.env.USERPROFILE = root
process.env.HOME = root

const runnerUrl = new URL('../lib/codex-v2.js', import.meta.url).href
const hooks = registerHooks({
  load(url, context, next) {
    if (url === runnerUrl) return {
      format: 'module',
      source: `export const createRunner = () => ({ consult: request => globalThis.advisorFixture(request), dispose() {} });
               export const resolveCodexBin = () => null;`,
      shortCircuit: true,
    }
    return next(url, context)
  },
})

function fixtureSession(id = 'session-fixture') {
  const events = []
  const agent = {
    id, status: 'running',
    session: { header:{createdAt:1}, get seq(){return events.length}, eventAt:n=>events[n] },
  }
  let start
  let turn = 0
  const agents = {
    get:id=>id===agent.id?agent:null,
    currentInitiator:()=>agent,
    turnBoundaryOf:()=>({openTurnStartSeq:start}),
  }
  const human = (text, kind = 'user', rpcId) => events.push({type:'user/message',data:{source:{kind,rpcId},content:[{type:'text',text}]}})
  return {
    agent, agents, human,
    get cursor() { return events.length - 1 },
    get start() { return start },
    pointToTurn(seq) { start = seq },
    endTurn(kind = 'completed') { events.push({ type: 'turn/end', data: { turn, reason: { kind } } }); start = null; agent.status = 'idle' },
    newTurn(text, rpcId) {
      agent.status = 'running'
      start = events.length
      events.push({ type: 'turn/start', data: { turn: ++turn } })
      human(text, 'user', rpcId)
    },
    records(afterSeq) { return events.map((event,seq)=>({...event,seq})).slice(afterSeq + 1) },
  }
}

try {
  const { apply } = await import('../index.js')
  hooks.deregister()
  const fixture = fixtureSession()
  const registered = new Map(), routes = new Map(), cleanups = []
  const host = {
    agents:fixture.agents,
    tools:{register(tool,options){registered.set(tool.name,{tool,options});return ()=>registered.delete(tool.name)}},
    systemPrompt:{section(){return ()=>{}}},
    workingDirectory:{ensure:async()=>root},
    connection:{fetch:{register(route){routes.set(route.path, route.fetch)}}},
    effect(fn){cleanups.push(fn())},
    logger:{warn(){}},
  }
  const exec = {agent:fixture.agent,signal:new AbortController().signal}
  const tool = kind => registered.get('codex_'+kind).tool
  const invoke = (kind,args) => tool(kind).execute(args,exec)
  const requests = []
  let awaiting, resume
  let unavailable = false
  let invalidAnswer = false
  globalThis.advisorFixture = async request => {
    requests.push(request)
    if (awaiting) await awaiting
    if (unavailable) throw Object.assign(new Error('unavailable'),{code:'gateway-unavailable'})
    const answers = {
      plan: {task:'修改审批快照',assumptions:[],steps:[],decisions:[],acceptance:['旧审批人保持不变'],risks:[],openQuestions:[]},
      ask: {answer:'保留历史快照',keyPoints:[],nextAction:'用旧快照核对',openQuestions:[]},
      decide: {question:'如何判断',decision:'读取快照',rationale:'有持久记录',confidence:1,alternatives:[],nextAction:'核对',openQuestions:[]},
      review: {verdict:'approve',summary:'已核对',findings:[],missingTests:[],nextAction:'核对结果'},
    }
    return {answer:invalidAnswer?'not JSON':JSON.stringify(answers[request.kind]),meta:{elapsedMs:42,model:'fixture',effort:request.effort,sandbox:'read-only',cwd:root,usage:{input_tokens:19,cached_input_tokens:7,output_tokens:3}}}
  }
  const reload = options => {
    while (cleanups.length) cleanups.pop()()
    apply(host,{page:false,reverseBridge:false,...options})
  }

  reload()
  fixture.newTurn('小改动')
  await assert.rejects(invoke('ask',{question:'如何改？'}),/触发原因/)
  await assert.rejects(invoke('review',{focus:'检查 diff'}),/@codex/)
  assert.equal(requests.length,0)

  fixture.newTurn('给审批增加多人负责人，保持历史兼容')
  const plan = {task:'设计历史兼容',reason:'planning',context:'旧单保存单人快照'}
  awaiting = new Promise(resolve=>{resume=resolve})
  const first = invoke('plan',plan)
  await assert.rejects(invoke('ask',{question:'同回合再问',reason:'decision',context:'同一证据'}),{code:'ADVISOR_IN_PROGRESS_OR_UNKNOWN'})
  resume()
  const result = await first
  awaiting = null
  assert.equal(requests.length,1)
  assert.equal(requests[0].noRetry,true)
  assert.equal(requests[0].effort,'low')
  assert.equal(requests[0].timeoutMs,90_000)
  assert.match(requests[0].prompt,/旧单保存单人快照/)
  assert.equal(result._meta.source,'automatic')
  assert.equal(result._meta.cachedInputTokens,7)
  assert.deepEqual(tool('plan').output.presentationMeta(plan,result),result._meta)

  reload()
  const replay = await invoke('plan',plan)
  assert.equal(replay._meta.consultationId,result._meta.consultationId)
  assert.equal(replay._meta.reused,true)
  await assert.rejects(invoke('ask',{question:'别的问法',reason:'decision',context:'同一证据'}),{code:'ADVISOR_BUDGET_USED'})
  assert.equal(requests.length,1)

  fixture.human('@codex\n再确认旧审批的处理', 'plugin')
  assert.equal(nativeAdvisorScope(fixture.agents,fixture.agent).manualSeq,null,'a program message cannot grant a manual call')
  fixture.human('@codex\n再确认旧审批的处理')
  const manual = await invoke('ask',{question:'旧审批如何验证'})
  assert.equal(manual._meta.source,'manual')
  assert.notEqual(manual._meta.consultationId,result._meta.consultationId)
  assert.equal(requests[1].sessionKey,requests[0].sessionKey)

  fixture.newTurn('一条新的任务需要判断')
  const ask = {question:'给出下一步',reason:'blocked',context:'相同错误出现两次'}
  unavailable = true
  await assert.rejects(invoke('ask',ask),/gateway-unavailable/)
  await assert.rejects(invoke('ask',ask),{code:'ADVISOR_BUDGET_USED'})
  assert.equal(requests.length,3,'a failed automatic consultation is not dispatched again')
  assert.notEqual(requests[2].sessionKey,requests[0].sessionKey)
  unavailable = false

  reload({advisorMode:'manual'})
  fixture.newTurn('按手动模式处理')
  await assert.rejects(invoke('ask',ask),/@codex/)
  fixture.newTurn('@codex\n按手动模式询问专家')
  await invoke('ask',{question:'请给出一个建议'})
  globalThis.__dshCodexBridgeOwnedSessions.add(fixture.agent.id)
  assert.equal(registered.get('codex_ask').options.when({agent:fixture.agent}),false)
  await assert.rejects(invoke('ask',ask),/由 Codex 发起/)
  globalThis.__dshCodexBridgeOwnedSessions.delete(fixture.agent.id)
  assert.equal(requests.length,4)

  const records = join(root,'.dsh','codex-bridge','advisor-v1')
  const filenames = await readdir(records)
  assert.equal(filenames.filter(name=>name.endsWith('.claim.json')).length,4)
  const persisted = JSON.parse(await readFile(join(records,result._meta.consultationId.slice('consult-'.length)+'.result.json'),'utf8'))
  assert.equal(persisted.value._meta.inputTokens,19)
  assert.equal(persisted.value.acceptance[0],'旧审批人保持不变')
  const crashScope = {turnKey:'interrupted',manualSeq:null}
  const crashInput = {kind:'ask',question:'one question',input:{question:'one question'}}
  createAdvisorBudget(records)(crashScope,crashInput)
  assert.throws(()=>createAdvisorBudget(records)(crashScope,crashInput),{code:'ADVISOR_IN_PROGRESS_OR_UNKNOWN'})

  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  await writeFile(join(cwd,'sample.txt'),'BEFORE_RANGE\r\n匹配这里\r\nRANGE_END\r\nAFTER_RANGE\r\n')
  await writeFile(join(cwd,'legacy.txt'),'LEGACY_PATH_CONTENT')
  await writeFile(join(cwd,'binary.bin'),Buffer.from([65,0,66]))
  await writeFile(join(cwd,'large.txt'),'a'.repeat(49000))
  const external = join(root,'external')
  await mkdir(external)
  await writeFile(join(external,'outside.txt'),'OUTSIDE_SECRET')
  await symlink(external,join(cwd,'escape'),'junction')
  host.workingDirectory.ensure=async()=>cwd
  const sampleRange = {path:'sample.txt',startLine:2,endLine:3}
  const bytes = await gatherFiles(cwd,[],500,[{...sampleRange,path:'escape/outside.txt'},{...sampleRange,path:'../external/outside.txt'},sampleRange])
  assert.doesNotMatch(bytes,/OUTSIDE_SECRET|BEFORE_RANGE|AFTER_RANGE/)
  assert.match(bytes,/lines="2-3">\n匹配这里\nRANGE_END/)
  const capped = await gatherFiles(cwd,['large.txt'],300,[
    {...sampleRange,path:'binary.bin'}, {...sampleRange,path:'.'},
  ])
  assert.ok(capped.length <= 300)
  assert.match(capped,/binary file/)
  assert.match(capped,/too large/)
  assert.match(capped,/ranges require a file/)

  reload({maxContextChars:10000})
  fixture.newTurn('根据两行证据作决定')
  await assert.rejects(invoke('decide',{question:'范围有误',reason:'decision',fileRanges:[{...sampleRange,endLine:1}]}),/有效闭区间/)
  await invoke('decide',{question:'按部分文件判断',reason:'decision',fileRanges:[sampleRange],paths:['legacy.txt'],diff:' \n '})
  assert.match(requests.at(-1).prompt,/匹配这里\nRANGE_END/)
  assert.match(requests.at(-1).prompt,/LEGACY_PATH_CONTENT/)
  assert.doesNotMatch(requests.at(-1).prompt,/BEFORE_RANGE|AFTER_RANGE/)

  for (const kind of ['plan','decide','ask','review']) {
    assert.ok(tool(kind).parameters.properties.fileRanges)
    assert.ok(tool(kind).parameters.properties.diff)
    fixture.newTurn(kind==='review'?'@codex\n审查这段显式 diff':'用显式 diff 作为唯一证据')
    const input = kind==='plan' ? {task:'规划',reason:'planning'}
      : kind==='review' ? {target:'files'} : {question:'下一步',reason:'decision'}
    await invoke(kind,{...input, ...(kind==='review'?{}:{fileRanges:[sampleRange],paths:['legacy.txt']}),diff:'EXPLICIT_DIFF\n'+('X'.repeat(21000))+'DIFF_TAIL'})
    const prompt = requests.at(-1).prompt
    assert.match(prompt,/<diff_under_review>\nEXPLICIT_DIFF/)
    assert.equal(prompt.includes('\n<repo_files>\n'),false)
    assert.equal(/RANGE_END|LEGACY_PATH_CONTENT|DIFF_TAIL/.test(prompt),false)
    assert.equal(/<diff_under_review>\n([\s\S]+?)\n<\/diff_under_review>/.exec(prompt)[1].length,20000)
  }
  fixture.newTurn('@codex\n只审查两行')
  await invoke('review',{target:'files',fileRanges:[sampleRange]})
  assert.match(requests.at(-1).prompt,/匹配这里\nRANGE_END/)
  assert.doesNotMatch(requests.at(-1).prompt,/BEFORE_RANGE|AFTER_RANGE/)

  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '--quiet')
  await writeFile(join(cwd,'staged.txt'),'INDEX_LINE\n')
  git('add','--','staged.txt')
  await writeFile(join(cwd,'staged.txt'),'WORKTREE_LINE\n')
  const stagedRange = {path:'staged.txt',startLine:1,endLine:1}
  fixture.newTurn('@codex\n审查 Git 暂存区')
  const beforeReview = requests.length
  for (const paths of [undefined, ['staged.txt']]) {
    await assert.rejects(
      invoke('review',{target:'staged',paths,fileRanges:[stagedRange]}),
      /target "staged" requires an explicit diff when fileRanges are supplied/,
    )
  }
  assert.equal(requests.length,beforeReview)
  await invoke('review',{target:'staged',paths:['staged.txt']})
  assert.match(requests.at(-1).prompt,/\+INDEX_LINE/)
  assert.doesNotMatch(requests.at(-1).prompt,/WORKTREE_LINE/)
  fixture.newTurn('@codex\n使用我提供的暂存差异')
  await invoke('review',{target:'staged',paths:['staged.txt'],fileRanges:[stagedRange],diff:'EXPLICIT_STAGED_DIFF'})
  assert.match(requests.at(-1).prompt,/<diff_under_review>\nEXPLICIT_STAGED_DIFF/)
  assert.doesNotMatch(requests.at(-1).prompt,/INDEX_LINE|WORKTREE_LINE/)

  reload({page:true})
  const request = (path, body) => new Request('http://host.test'+path,{method:'POST',headers:{origin:'http://host.test'},body:JSON.stringify(body)})
  const pageRoute = '/api/dsh-codex-bridge.v2.page'
  const metricsRoute = '/api/dsh-codex-bridge.v2.task-workbench'
  const consult = (fields = {}) => routes.get(pageRoute)(request(pageRoute,{action:'consult',kind:'ask',prompt:'手动咨询',...fields}))
  const queryMetrics = async () => (await routes.get(metricsRoute)(request(metricsRoute,{action:'metrics'}))).json()
  const pageReceipt = await (await consult()).json()
  assert.match(pageReceipt.meta.consultationId,/^consult-[0-9a-f]{64}$/)
  invalidAnswer = true
  assert.equal((await consult()).status,502)
  invalidAnswer = false
  const publicReport = await queryMetrics()
  assert.equal(publicReport.ok,true)
  assert.deepEqual(publicReport.value.groups,[])
  const manualMetrics = publicReport.value.unattributed.consultations.manual
  assert.equal(manualMetrics.failed,1)
  assert.equal(manualMetrics.usage.inputTokens.value,19*manualMetrics.count)
  assert.doesNotMatch(JSON.stringify(publicReport),/session-fixture|手动咨询|consult-[0-9a-f]{64}/)

  const nativeSessions = new Map()
  const taskRoute = '/api/dsh-codex-bridge.v2.tasks'
  const { ensureTokenFile, isInternalSessionId } = await import('../lib/dsh-exec-v4.js')
  const { token } = await ensureTokenFile()
  const taskCall = async body => {
    const response = await routes.get(taskRoute)(new Request('http://host.test'+taskRoute, {
      method: 'POST', headers: { authorization: 'Bearer '+token }, body: JSON.stringify(body),
    }))
    const reply = await response.json()
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return reply.value
  }
  const settle = async (taskId, ...states) => {
    for (let i = 0; i < 150; i++) {
      const task = await taskCall({ action: 'get', taskId })
      if (states.includes(task.state)) return task
      await delay(20)
    }
    assert.fail('task did not reach '+states.join('/'))
  }

  let initiatingAgent
  let onPrompt
  let promptFailure
  host.agents = {
    get: id => nativeSessions.get(id)?.agent ?? fixture.agents.get(id),
    turnBoundaryOf(session) {
      if (session === fixture.agent.session) return fixture.agents.turnBoundaryOf()
      return { openTurnStartSeq: [...nativeSessions.values()].find(native=>native.agent.session===session)?.start }
    },
    currentInitiator: () => initiatingAgent ?? fixture.agent,
  }
  const selection = { provider: 'fixture', model: 'dsh-model' }
  host.llm = { resolveCallConfig: async () => ({}) }
  host.sessionController = {
    async modelCatalog() {
      return { default: selection, routableProviders: ['fixture'], failures: [],
        groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: 'dsh-model', name: 'DSH fixture' }] }] }
    },
    async create() {
      const id = 'session-advisor-task-'+nativeSessions.size
      const native = fixtureSession(id)
      native.agent.status = 'idle'
      native.agent.model = { select() {}, current: () => selection }
      nativeSessions.set(id, native)
      return { sessionId: id }
    },
    async resolveAgent(id) { return { agent: nativeSessions.get(id).agent } },
    async state({ sessionId }) {
      const native = nativeSessions.get(sessionId)
      return { running: native.agent.status === 'running', pendingInput: [], cursor: native.cursor }
    },
    async prompt({ requestId, sessionId, content }) {
      const native = nativeSessions.get(sessionId)
      // The host assembles the tool list before publishing user/message.
      native.visibleBeforeMessage = registered.get('codex_ask').options.when({ agent: native.agent })
      native.newTurn(content[0].text, requestId)
      initiatingAgent = native.agent
      try { await onPrompt(native, requestId) }
      catch (error) { promptFailure ??= error; native.endTurn('error') }
      finally { initiatingAgent = undefined }
      return { accepted: true }
    },
    async wait({ sessionId, afterSeq }) {
      return { output: { records: nativeSessions.get(sessionId).records(afterSeq) } }
    },
    async events({ address }) {
      return { records: nativeSessions.get(address.sessionId).records(-1) }
    },
    async cancel({ sessionId }) {
      const native = nativeSessions.get(sessionId)
      if (native.agent.status === 'running' && !native.holdCancellation) native.endTurn('cancelled')
    },
  }
  const callNative = (native, kind, args) => tool(kind).execute(args, { agent: native.agent, signal: exec.signal })
  let task, firstRun, retryRun, firstReceipt, retryReceipt, pageInBoundSession, oldTurn
  onPrompt = async (native, requestId) => {
    const live = await taskCall({ action: 'get', taskId: task.taskId })
    assert.equal(live.state, 'RUNNING')
    assert.equal(live.run.sessionId, native.agent.id)
    assert.equal(live.run.dispatchRequestId, requestId)
    assert.equal(live.run.baseline, native.start - 1)
    assert.equal(native.visibleBeforeMessage, true, 'the real bridge-dispatched run exposes the advisor during tool assembly')
    assert.equal(isInternalSessionId(native.agent.id), true)
    oldTurn = native.start

    // A bridge goal can start with @codex because the native RPC marks it as a user message.
    // That generated message must not grant a manual consultation.
    await assert.rejects(callNative(native, 'review', { focus: '伪造人工触发', diff: 'fixture' }), /明确发起|由 Codex 发起/)
    assert.equal(registered.get('codex_review').options.when({agent:native.agent}), false)

    firstReceipt = await callNative(native, 'ask', { ...ask, taskId: 'forged-task', runId: 'forged-run' })
    assert.equal(firstReceipt._meta.source, 'automatic')
    assert.equal(requests.at(-1).textOnly, true)
    const replay = await callNative(native, 'ask', ask)
    assert.equal(replay._meta.consultationId, firstReceipt._meta.consultationId)
    assert.equal(replay._meta.reused, true)
    await assert.rejects(callNative(native, 'ask', { ...ask, question: '不同问题' }), { code: 'ADVISOR_BUDGET_USED' })
    pageInBoundSession = (await (await consult({ taskId: live.taskId, runId: live.activeRunId })).json()).meta
    native.endTurn('error')
  }
  reload({ page: true, reverseBridge: true })
  await ensureTokenFile()
  task = await taskCall({ action: 'submit', cwd, idempotencyKey: 'real-advisor-task', executionMode: 'planned',
    goal: '@codex\n执行真实工作台任务', plan: '核对审批快照' })
  firstRun = (await settle(task.taskId, 'FAILED')).run
  if (promptFailure) throw promptFailure

  onPrompt = async (native, requestId) => {
    const open = native.start
    native.pointToTurn(oldTurn)
    await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起/)
    native.pointToTurn(open)
    const originalEventAt = native.agent.session.eventAt
    try {
      native.agent.session.eventAt = seq => seq === open + 1 ? undefined : originalEventAt(seq)
      await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起/)
      native.agent.session.eventAt = seq => seq === open + 1
        ? { ...originalEventAt(seq), data: { ...originalEventAt(seq).data, source: { kind: 'user', rpcId: 'unrelated-rpc' } } }
        : originalEventAt(seq)
      await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起/)
    } finally {
      native.agent.session.eventAt = originalEventAt
    }
    initiatingAgent = native.agent
    const actualCwd = host.workingDirectory.ensure
    host.workingDirectory.ensure = async () => root
    try {
      retryReceipt = await callNative(native, 'ask', ask)
      assert.equal(requests.at(-1).cwd, cwd, 'context is collected from the bound task workspace')
    } finally {
      host.workingDirectory.ensure = actualCwd
    }
    initiatingAgent = fixture.agent
    await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起|无法确认/)
    initiatingAgent = native.agent
    assert.notEqual(requestId, firstRun.dispatchRequestId)
    native.endTurn()
  }
  const retry = await taskCall({ action: 'retry', taskId: task.taskId, idempotencyKey: 'real-advisor-retry' })
  retryRun = (await settle(task.taskId, 'REVIEW_REQUIRED')).run
  if (promptFailure) throw promptFailure
  assert.notEqual(retryRun.runId, firstRun.runId)
  assert.equal(retryRun.sessionId, firstRun.sessionId)
  assert.equal(retryRun.runId, retry.activeRunId)

  onPrompt = async native => {
    native.holdCancellation = true
    const live = await taskCall({ action: 'get', taskId: task.taskId })
    const cancellation = await taskCall({ action: 'cancel', taskId: live.taskId, runId: live.activeRunId })
    assert.equal(cancellation.state, 'CANCEL_REQUESTED')
    assert.equal(registered.get('codex_ask').options.when({ agent: native.agent }), false)
    await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起/)
  }
  await taskCall({ action: 'retry', taskId: task.taskId, idempotencyKey: 'real-advisor-cancel' })
  const uncertain = await settle(task.taskId, 'RECONCILING')
  if (promptFailure) throw promptFailure
  const native = nativeSessions.get(uncertain.run.sessionId)
  try {
    initiatingAgent = native.agent
    assert.equal(registered.get('codex_ask').options.when({ agent: native.agent }), false)
    await assert.rejects(callNative(native, 'ask', ask), /由 Codex 发起/)
  } finally {
    initiatingAgent = undefined
    native.endTurn('cancelled')
    await taskCall({ action: 'reconcile', taskId: task.taskId })
  }

  fixture.newTurn('普通原生咨询')
  const ordinary = await invoke('ask', { ...ask, taskId: task.taskId, runId: retryRun.runId })
  const receipts = (await readConsultationMetrics(records)).records
  const binding = id => {
    const receipt = receipts.find(record => record.consultationId === id)
    return [receipt.taskId, receipt.runId]
  }
  assert.deepEqual(binding(firstReceipt._meta.consultationId), [task.taskId, firstRun.runId])
  assert.deepEqual(binding(retryReceipt._meta.consultationId), [task.taskId, retryRun.runId])
  assert.deepEqual(binding(pageInBoundSession.consultationId), [undefined, undefined])
  assert.deepEqual(binding(ordinary._meta.consultationId), [undefined, undefined])
  const finalReport = (await queryMetrics()).value
  const group = finalReport.groups.find(group => group.executionMode === 'planned' && group.projectKey)
  assert.equal(group.consultations.automatic.count, 2)
  assert.deepEqual(group.consultations.automatic.usage.inputTokens, { value: 38, known: 2, unknown: 0 })
  assert.equal(finalReport.unattributed.consultations.automatic.count, publicReport.value.unattributed.consultations.automatic.count + 1)
  assert.equal(finalReport.unattributed.consultations.manual.count, manualMetrics.count + 1)

  const logged = (await readdir(records)).length
  const observed = (await readConsultationMetrics(records)).records
  reload({page:true,logRuns:false})
  assert.equal((await (await consult()).json()).meta.consultationId,undefined)
  fixture.newTurn('@codex\n关闭日志的咨询')
  await invoke('ask',{question:'仍允许显式咨询'})
  assert.equal((await readdir(records)).length,logged+2,'only native budget claim/result must remain when logging is off')
  assert.equal((await queryMetrics()).value.unattributed.consultationCoverage,'disabled')
  const consultationRecords = (await readConsultationMetrics(records)).records
  assert.deepEqual(consultationRecords,observed,'logging-off budget bookkeeping is excluded after reenabling logs')
  fixture.agent.status = 'idle'
  assert.equal(nativeAdvisorScope(fixture.agents,fixture.agent),null)
  while (cleanups.length) cleanups.pop()()

  const appServerUrl = new URL('../lib/appserver.js', import.meta.url).href
  const fixtureRunnerUrl = runnerUrl+'?transport-fixture'
  const appServerHooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'node:child_process' && context.parentURL === fixtureRunnerUrl) {
        return { url: 'data:text/javascript,'+encodeURIComponent(`
          export { spawnSync } from 'node:child_process';
          export const spawn = (...args) => globalThis.advisorSpawnFixture(...args);
        `), shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (url === appServerUrl) return {
        format: 'module',
        source: `export const createAppServerSession = () => ({ alive:true, consult: () => globalThis.advisorTransportFixture(), dispose() {} });`,
        shortCircuit: true,
      }
      return next(url, context)
    },
  })
  const { createRunner } = await import(fixtureRunnerUrl)
  appServerHooks.deregister()
  const runner = createRunner({codexPath:process.execPath,logRuns:false,sandbox:'danger-full-access'})
  try {
    let calls = 0
    globalThis.advisorTransportFixture = async () => {
      calls++
      throw Object.assign(new Error('tool reply lost'),{code:'no-answer'})
    }
    await assert.rejects(runner.consult({prompt:'fixture',cwd:root,sessionKey:'transport',noRetry:true}),{code:'no-answer'})
    assert.equal(calls,1)
    assert.equal(runner.stats().sessions.length,0,'the next authorized turn can open a healthy session')

    const { EventEmitter } = await import('node:events')
    const { PassThrough } = await import('node:stream')
    globalThis.advisorSpawnFixture = (command, args, options) => {
      assert.equal(command, process.execPath)
      assert.equal(args[0], 'exec')
      assert.equal(args[args.indexOf('-s') + 1], 'read-only')
      assert.equal(args[args.indexOf('-C') + 1], options.cwd)
      assert.notEqual(options.cwd, cwd)
      assert.ok(!args.includes('--ignore-user-config'), 'preserve user model_provider / gateway config')
      assert.equal(options.env?.DSH_BRIDGE_ADVISOR_LEAF, '1')
      assert.equal(options.env?.DSH_BRIDGE_TOKEN, undefined)
      for (const required of ['mcp_servers.dsh_bridge.enabled=false', 'web_search="disabled"',
        'features.shell_tool=false', 'features.unified_exec=false', 'features.plugins=false',
        'features.hooks=false', 'features.multi_agent=false', 'features.multi_agent_v2=false']) {
        assert.ok(args.includes(required), required)
      }
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
      child.stdin.on('data', data => assert.equal(data.toString(), 'bounded task evidence'))
      child.stdin.on('end', () => {
        child.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fixture advice'}}))
        child.emit('close', 0)
      })
      return child
    }
    const leaf = await runner.consult({prompt:'bounded task evidence',cwd,sessionKey:'transport',textOnly:true,noRetry:true})
    assert.equal(leaf.answer,'fixture advice')
    assert.equal(calls,1,'a task-bound consultation must not reuse the configured app-server')
  } finally {
    delete globalThis.advisorTransportFixture
    delete globalThis.advisorSpawnFixture
    await runner.dispose()
  }
  console.log('PASS: native expert authority, replay, range/diff context, manual page metrics, logging policy and reverse bridge protection.')
} finally {
  delete globalThis.advisorFixture
  if (priorProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = priorProfile
  if (priorHome === undefined) delete process.env.HOME
  else process.env.HOME = priorHome
  await rm(root,{recursive:true,force:true})
}
