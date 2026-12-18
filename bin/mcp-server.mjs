#!/usr/bin/env node
// Codex launches this zero-dependency stdio server. stdout is reserved for
// JSON-RPC frames except when the user explicitly requests --help or --version.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DISCOVERY_FILE } from '../lib/endpoint-discovery.js';
import { normalizeDelivery } from '../lib/task-delivery.js';
import { createTaskCard } from './mcp-apps.mjs';
import { MAX_TIMEOUT_MS } from './mcp-http.mjs';
import { PROTOCOL_VERSIONS, startStdioServer } from './mcp-rpc.mjs';
import { createToolService } from './mcp-tools.mjs';

const SERVER_NAME = 'dsh-codex-bridge';

const SERVER_VERSION = (() => {
  for (const manifest of ['../.codex-plugin/plugin.json', '../package.json']) {
    try {
      const pkg = JSON.parse(fs.readFileSync(new URL(manifest, import.meta.url), 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {}
  }
  return '0.1.0';
})();

const DEFAULT_TIMEOUT_MS = 600000;

// ── stderr 诊断 ────────────────────────────────────────────────────────────
// 永远不打印 token：只打印来源（cli/env/file）与长度，够排查即可。
function log(...args) {
  try {
    process.stderr.write(`[${SERVER_NAME}] ${args.map(String).join(' ')}\n`);
  } catch {}
}

// ── CLI / env 配置（priority: CLI > env > default）──────────────────────────
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const take = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        i += 1;
        return next;
      }
      return undefined;
    };
    switch (name) {
      case 'url': out.url = take(); break;
      case 'token': out.token = take(); break;
      case 'token-file': out.tokenFile = take(); break;
      case 'timeout-ms': out.timeoutMs = take(); break;
      case 'default-delivery': out.defaultDelivery = take(); break;
      case 'tool-profile': out.toolProfile = take(); break;
      case 'help': out.help = true; break;
      case 'version': out.version = true; break;
      default:
        // 未知参数：不崩，只记 stderr（Codex 注册时可能多带参数，别因此让服务器起不来）
        log(`忽略未知参数 --${name}`);
        break;
    }
  }
  return out;
}

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function buildConfig(argv) {
  const cli = parseArgs(argv);
  const tokenFromCli = typeof cli.token === 'string' && cli.token.trim() ? cli.token.trim() : '';
  const token = tokenFromCli || (process.env.DSH_BRIDGE_TOKEN || '').trim();
  const tokenFile = (typeof cli.tokenFile === 'string' && cli.tokenFile.trim())
    || (process.env.DSH_BRIDGE_TOKEN_FILE || '').trim()
    || path.join(os.homedir(), '.dsh', 'codex-bridge', 'http-token');
  // An explicitly empty/missing --url is invalid, not permission to fall back.
  const explicitUrl = Object.hasOwn(cli, 'url')
    ? (cli.url ?? '')
    : process.env.DSH_BRIDGE_URL;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (typeof cli.timeoutMs === 'string' && cli.timeoutMs.trim()) {
    const value = Number(cli.timeoutMs);
    if (Number.isFinite(value) && value > 0) timeoutMs = value;
  } else if (process.env.DSH_BRIDGE_TIMEOUT_MS) {
    timeoutMs = envNumber('DSH_BRIDGE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
  }
  timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutMs)));

  const profileSource = Object.hasOwn(cli, 'toolProfile') ? '--tool-profile' : 'DSH_BRIDGE_TOOL_PROFILE';
  const requestedProfile = Object.hasOwn(cli, 'toolProfile') ? cli.toolProfile : process.env.DSH_BRIDGE_TOOL_PROFILE;
  const toolProfile = requestedProfile === 'full' ? 'full' : 'core';
  if (requestedProfile !== 'full' && requestedProfile !== 'core' &&
      (requestedProfile !== undefined || Object.hasOwn(cli, 'toolProfile'))) {
    log(`${profileSource} 需要 core 或 full，使用默认 core。`);
  }
  const defaultDelivery = cli.defaultDelivery === 'conversation' ? undefined : normalizeDelivery(cli.defaultDelivery);
  if (defaultDelivery === undefined && Object.hasOwn(cli, 'defaultDelivery')) {
    log('--default-delivery 需要 background 或 wait，使用默认 background。');
  }

  return {
    explicitUrl,
    // Do not resolve at startup: discovery can appear/change after MCP initialize.
    endpointSource: explicitUrl === undefined ? `discovery-file(${DEFAULT_DISCOVERY_FILE})` : 'cli/env (validated per request)',
    // 注意：token 分两路保存。CLI/env 给的 token 固定不变；token 文件在**每次调用时**重读，
    // 因为 DSH 侧可能在 MCP 服务端启动之后才首次生成令牌文件（首启时序），缓存会导致一直 401。
    token,
    tokenFile,
    timeoutMs,
    toolProfile,
    defaultDelivery: defaultDelivery ?? 'background',
    help: cli.help === true,
    version: cli.version === true,
  };
}

const CONFIG = buildConfig(process.argv.slice(2));

if (CONFIG.help) {
  // 显式 --help 是「人手动执行」的场景（不是 Codex spawn），此时走 stdout 无风险且已立刻退出。
  process.stdout.write([
    `${SERVER_NAME} ${SERVER_VERSION} — MCP stdio server (Codex → DSH)`,
    '',
    '用法: node bin/mcp-server.mjs [--url <base>] [--token <t>] [--token-file <p>] [--timeout-ms <ms>]',
    '',
    '  --url / DSH_BRIDGE_URL             显式本机 HTTP origin（CLI 优先于 env）',
    '                                      否则每次请求读取 ~/.dsh/codex-bridge/dsh-origin.json',
    '                                      仅 127.0.0.1 / localhost / [::1]，无旧端口 fallback',
    '  --token / DSH_BRIDGE_TOKEN         bearer token（优先于 token 文件）',
    '  --token-file / DSH_BRIDGE_TOKEN_FILE',
    '                                      token 文件，默认 ~/.dsh/codex-bridge/http-token',
    '  --timeout-ms / DSH_BRIDGE_TIMEOUT_MS  单次 execute 默认预算，默认 600000',
    '  --default-delivery background|wait  默认 background，兼容 live 和 return',
    '  --tool-profile core|full / DSH_BRIDGE_TOOL_PROFILE  默认 core，CLI 优先于 env',
    '',
    '注册到 Codex（由人执行）: codex mcp add dsh_bridge -- node <此文件绝对路径>',
  ].join('\n') + '\n');
  process.exit(0);
}

if (CONFIG.version) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}


const serverInfo = { name: SERVER_NAME, version: SERVER_VERSION };
const taskCard = createTaskCard();
const tools = createToolService(CONFIG, taskCard, { version: SERVER_VERSION, log });
startStdioServer({ config: CONFIG, serverInfo, taskCard, tools, log });

log(
  `启动: v${SERVER_VERSION} pid=${process.pid}`,
  `endpoint=${CONFIG.endpointSource}`,
  `token=${CONFIG.token ? 'cli/env' : `file(${CONFIG.tokenFile})`}`,
  `timeoutMs=${CONFIG.timeoutMs}`,
  `toolProfile=${CONFIG.toolProfile}`,
  `defaultDelivery=${CONFIG.defaultDelivery}`,
  `protocols=${PROTOCOL_VERSIONS.join('/')}`,
  `node=${process.version}`
);
