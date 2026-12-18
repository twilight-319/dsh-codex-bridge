// MCP stdio uses one UTF-8 JSON-RPC message per line. Send diagnostics to stderr.
// 未识别的客户端版本回退到最早支持的版本。
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const PROTOCOL_FALLBACK = '2024-11-05';
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

// JSON-RPC 2.0 标准码 + MCP 的补充约定
const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

export class InvalidParams extends Error {}

export function requireObject(value, what) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParams(`${what} 必须是对象，收到 ${Array.isArray(value) ? 'array' : typeof value}`);
  }
  return value;
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && PROTOCOL_VERSIONS.includes(requested)) return requested;
  return PROTOCOL_FALLBACK;
}

export function startStdioServer({ config, serverInfo, taskCard, tools, log }) {
  // ── stdout 帧写出 ──────────────────────────────────────────────────────────
  let stdoutBroken = false;

  function writeFrame(value) {
    if (stdoutBroken) return;
    let line;
    try {
      line = JSON.stringify(value);
    } catch (error) {
      log('序列化响应失败:', error?.message ?? String(error));
      return;
    }
    try {
      process.stdout.write(line + '\n');
    } catch (error) {
      // 客户端已经关掉管道：继续跑没意义，但也不能在 stdout 上写任何东西。
      stdoutBroken = true;
      log('stdout 写入失败，进入关闭流程:', error?.message ?? String(error));
      shutdown(0);
    }
  }

  function writeResult(id, result) {
    writeFrame({ jsonrpc: '2.0', id, result });
  }

  function writeError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    writeFrame({ jsonrpc: '2.0', id, error });
  }

  async function handleRequest(message) {
    const { id, method, params } = message;
    switch (method) {
      case 'initialize': {
        const p = requireObject(params, 'params');
        taskCard.negotiate(p.capabilities);
        const protocolVersion = negotiateProtocolVersion(p.protocolVersion);
        log(
          'initialize:',
          `client=${p.clientInfo?.name ?? '?'}@${p.clientInfo?.version ?? '?'}`,
          `requestedProtocol=${p.protocolVersion ?? '(none)'}`,
          `negotiated=${protocolVersion}`,
          `endpoint=${config.endpointSource}`,
          `timeoutMs=${config.timeoutMs}`,
          `token=${config.token ? 'cli/env' : `file(${config.tokenFile})`}`
        );
        writeResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false }, ...(taskCard.enabled ? { resources: {} } : {}) },
          serverInfo,
          instructions: [
            `当前工具配置为 ${config.toolProfile}。core 提供七个交办、查询和处理任务的工具，支持 MCP Apps 时另提供 dsh_task_panel。`,
            `交办任务直接调用一次 dsh_task_submit，当前默认 delivery=${config.defaultDelivery}。同一任务保留原幂等键。`,
            'background 立即返回任务编号。支持 MCP Apps 时自动显示可刷新的任务卡，否则按回执到 DSH 工作台查看。',
            '用户明确要求在对话中等结果时使用 delivery=wait。调用在完成、需要处理或窗口结束时返回。审批在 DSH 原生会话处理。',
            '使用 dsh_status 检查版本、工具配置和连通性，使用 dsh_task_get 按原编号查看任务。',
          ].join('\n'),
        });
        return;
      }
      case 'ping':
        writeResult(id, {});
        return;
      case 'tools/list':
        writeResult(id, { tools: tools.list() });
        return;
      case 'resources/list':
        writeResult(id, { resources: taskCard.listResources() });
        return;
      case 'resources/read': {
        const resource = taskCard.readResource(params?.uri);
        if (!resource) throw new InvalidParams('未知任务卡资源。');
        writeResult(id, resource);
        return;
      }
      case 'tools/call': {
        const notify = (method, params) => writeFrame({ jsonrpc: '2.0', method, params });
        writeResult(id, await tools.call(id, params, notify));
        return;
      }
      default:
        writeError(id, RPC.METHOD_NOT_FOUND, `Method not found: ${method}`, { method });
    }
  }

  function isNotification(message) {
    return message && typeof message === 'object' && !Object.prototype.hasOwnProperty.call(message, 'id');
  }

  async function handleMessage(rawText) {
    let message;
    try {
      message = JSON.parse(rawText);
    } catch (error) {
      // 解析失败无法确定 id，按规范回 id: null。
      writeError(null, RPC.PARSE_ERROR, `Parse error: ${error?.message ?? String(error)}`);
      return;
    }

    if (Array.isArray(message)) {
      // MCP 2025-06-18 已移除 JSON-RPC 批处理；这里仍逐条处理，纯粹为了容错。
      for (const item of message) await handleSingle(item);
      return;
    }
    await handleSingle(message);
  }

  async function handleSingle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      writeError(null, RPC.INVALID_REQUEST, 'Invalid Request: 期望一个 JSON-RPC 2.0 对象');
      return;
    }
    const { method } = message;

    if (isNotification(message)) {
      // 通知永远不回帧。
      if (typeof method !== 'string') return;
      if (method === 'notifications/initialized') {
        log('收到 notifications/initialized，进入正常态');
        return;
      }
      if (method === 'notifications/cancelled') {
        tools.cancel(message.params?.requestId);
        return;
      }
      if (method === 'notifications/progress') return;
      log(`收到未处理的通知: ${method}`);
      return;
    }

    if (typeof method !== 'string' || !method) {
      writeError(message.id ?? null, RPC.INVALID_REQUEST, 'Invalid Request: 缺少 method');
      return;
    }
    if (message.jsonrpc !== '2.0') {
      writeError(message.id ?? null, RPC.INVALID_REQUEST, `Invalid Request: jsonrpc 必须是 "2.0"，收到 ${JSON.stringify(message.jsonrpc)}`);
      return;
    }

    try {
      await handleRequest(message);
    } catch (error) {
      if (error instanceof InvalidParams) {
        writeError(message.id ?? null, RPC.INVALID_PARAMS, error.message);
        return;
      }
      log(`内部错误 (${method}):`, error?.stack ?? String(error));
      writeError(message.id ?? null, RPC.INTERNAL_ERROR, `Internal error: ${error?.message ?? String(error)}`);
    }
  }

  let buffer = '';

  function onData(chunk) {
    buffer += chunk;
    // 帧处理：MCP stdio 是「一行一个 UTF-8 JSON」。只按 \n 切；\r\n 的 \r 在 trim 里去掉。
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const trimmed = line.replace(/\r$/, '');
      if (!trimmed.trim()) continue;
      handleMessage(trimmed).catch((error) => {
        log('帧处理异常（已兜底）:', error?.stack ?? String(error));
        writeError(null, RPC.INTERNAL_ERROR, `Internal error: ${error?.message ?? String(error)}`);
      });
    }
    if (buffer.length > MAX_FRAME_BYTES) {
      // 单行超过 4MB 基本只能是客户端发疯或流错位：不可恢复，清空并回一个 parse error。
      buffer = '';
      writeError(null, RPC.PARSE_ERROR, 'Parse error: 单帧超过大小上限，已丢弃缓冲');
    }
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', onData);
  process.stdin.on('error', (error) => log('stdin 错误:', error?.message ?? String(error)));
  process.stdin.on('end', () => {
    log('stdin 关闭，退出');
    // 留一点时间把最后几个响应刷出去（stdout 是同步写入，这里只是保守）。
    shutdown(0);
    setTimeout(() => process.exit(0), 50).unref?.();
  });

  let shuttingDown = false;
  function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      process.exitCode = code;
    } catch {}
  }

  process.on('SIGTERM', () => { log('收到 SIGTERM'); shutdown(0); process.exit(0); });
  process.on('SIGINT', () => { log('收到 SIGINT'); shutdown(0); process.exit(0); });

  // 全局兜底：单次工具调用的异常都在 handleRequest 里被转成 -32603 / isError，
  // 这里只为「绝不让进程因为一个漏网异常静默死掉」——客户端的 MCP 连接断了比报错更难排查。
  process.on('uncaughtException', (error) => {
    log('uncaughtException（已忽略并保持进程存活）:', error?.stack ?? String(error));
  });
  process.on('unhandledRejection', (reason) => {
    log('unhandledRejection（已忽略并保持进程存活）:', reason?.stack ?? String(reason));
  });
}
