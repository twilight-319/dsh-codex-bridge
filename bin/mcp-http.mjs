import fs from 'node:fs';
import http from 'node:http';
import { resolveEndpoint } from '../lib/endpoint-discovery.js';

export const MAX_TIMEOUT_MS = 600000;
const MAX_HTTP_BYTES = 8 * 1024 * 1024;

// ── token 读取 ─────────────────────────────────────────────────────────────
// 每次调用都重读文件：DSH 侧首次启动才生成令牌，MCP 进程常常更早起来。
function resolveToken(config) {
  if (config.token) return { ok: true, token: config.token, source: 'cli-or-env' };
  const file = config.tokenFile;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, message: `token file missing: ${file}`, hint: 'DSH 侧首次启动会生成该文件；也可用 --token / DSH_BRIDGE_TOKEN 显式提供。' };
    }
    return { ok: false, message: `token file unreadable: ${file}: ${error?.message ?? String(error)}` };
  }
  const token = raw.replace(/^\uFEFF/, '').trim();
  if (!token) {
    return { ok: false, message: `token file is empty: ${file}`, hint: '删除该文件后重启 DSH 会重新生成，或改用 --token 显式提供。' };
  }
  return { ok: true, token, source: 'token-file' };
}

// ── HTTP（node:http，超时由本模块计时器控制）──────────────────────────
// 默认的 fetch headers timeout 短于旧版同步执行的 600 秒预算。
function httpRequest({ url, method = 'GET', headers = {}, body = null, timeoutMs = 30000, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let res = null;
    let timer = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    let target;
    try {
      target = new URL(url);
    } catch (error) {
      finish(new Error('内部请求 URL 无效'));
      return;
    }
    // requestDsh already validates the origin. No redirects are followed, and
    // localhost is pinned to literal loopback (never trust OS/DNS to choose a remote IP).
    const hostname = target.hostname === 'localhost' ? '127.0.0.1' : target.hostname.replace(/^\[|\]$/g, '');
    const payload = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload) reqHeaders['content-length'] = Buffer.byteLength(payload);

    timer = setTimeout(() => {
      const error = new Error(`请求超时：${method} ${url} 超过 ${timeoutMs}ms 未完成`);
      error.code = 'DSH_TIMEOUT';
      finish(error);
      try { req?.destroy(error); } catch {}
      try { res?.destroy(); } catch {}
    }, timeoutMs);
    timer.unref?.();

    try {
      req = http.request({
        hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method,
        headers: reqHeaders,
        signal,
      }, (response) => {
        res = response;
        const chunks = [];
        let size = 0;
        let truncated = false;
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > MAX_HTTP_BYTES) {
            truncated = true;
            const error = new Error(`响应体过大（>${MAX_HTTP_BYTES} 字节），已中止读取`);
            error.code = 'DSH_BODY_TOO_LARGE';
            finish(error);
            try { response.destroy(); } catch {}
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(error));
        response.on('aborted', () => finish(Object.assign(new Error('响应被对端中断'), { code: 'DSH_ABORTED' })));
        response.on('end', () => {
          if (settled) return;
          finish(null, {
            status: response.statusCode || 0,
            headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8'),
            truncated,
          });
        });
      });
      req.on('error', (error) => finish(error));
      req.end(payload);
    } catch (error) {
      finish(error);
      try { req?.destroy(); } catch {}
    }
  });
}

export function describeNetworkError(error) {
  const code = String(error?.code ?? '');
  const base = error?.message ?? String(error);
  switch (code) {
    case 'ECONNREFUSED':
      return `${base}\n提示：${error?.dshOrigin ?? '当前 DSH origin'} 上没有进程监听，请启动或重载 DSH；显式 --url / DSH_BRIDGE_URL 请检查端口。不会自动重试执行任务。`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `${base}\n提示：主机名无法解析，检查 --url 是否写对。`;
    case 'DSH_TIMEOUT':
      return `${base}\n提示：DSH 侧结果可能未知；先查询原任务/会话，不要重复提交。旧同步工具最多10分钟，长任务请改用 dsh_task_submit + wait。`;
    case 'ECONNRESET':
    case 'EPIPE':
    case 'DSH_ABORTED':
      return `${base}\n提示：连接被对端中断，DSH 可能重启或崩溃。`;
    default:
      return `${base}${code ? `（code=${code}）` : ''}`;
  }
}

export function snippet(text, limit = 400) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return '(空响应体)';
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function authHint(config, tokenInfo) {
  if (tokenInfo.ok) {
    return `token 来源: ${tokenInfo.source}${tokenInfo.source === 'token-file' ? `（${config.tokenFile}）` : ''}`;
  }
  return tokenInfo.hint ? `${tokenInfo.message}\n${tokenInfo.hint}` : tokenInfo.message;
}

function scrubSecret(text, secret) {
  if (typeof text !== 'string' || !secret) return text;
  return text.includes(secret) ? text.split(secret).join('[REDACTED]') : text;
}

export async function requestDsh(config, { route, method, body, timeoutMs, signal }) {
  if (process.env.DSH_BRIDGE_ADVISOR_LEAF === '1') {
    const error = new Error('当前处于桥接参谋叶子调用中，禁止递归调用 DSH 执行桥。');
    error.code = 'ADVISOR_RECURSION_BLOCKED';
    throw error;
  }
  // Resolve before reading/attaching the bearer, on every request. Invalid explicit
  // configuration fails closed; it must never silently fall back to discovery.
  const { origin } = resolveEndpoint({ explicitUrl: config.explicitUrl });
  const tokenInfo = resolveToken(config);
  if (!tokenInfo.ok) {
    const error = new Error(tokenInfo.message);
    error.code = 'DSH_NO_TOKEN';
    error.tokenInfo = tokenInfo;
    throw error;
  }
  const url = `${origin}${route}`;
  const headers = {
    accept: 'application/json',
    authorization: `Bearer ${tokenInfo.token}`,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  // Deliberately one attempt only, especially POST: the host may have accepted
  // work before a connection reset, so rediscovery/retry could execute it twice.
  const response = await httpRequest({
    url,
    method,
    headers,
    body: body === undefined ? null : body,
    timeoutMs,
    signal,
  }).catch((error) => {
    if (error && typeof error.message === 'string') {
      error.message = scrubSecret(error.message, tokenInfo.token);
    }
    error.dshOrigin = origin;
    throw error;
  });

  response.text = scrubSecret(response.text, tokenInfo.token);

  const parsed = (() => {
    const text = response.text.trim();
    if (!text) return { json: null, empty: true };
    try {
      return { json: JSON.parse(text), empty: false };
    } catch {
      return { json: null, empty: false, invalid: true };
    }
  })();

  return { response, parsed, url, tokenInfo };
}
