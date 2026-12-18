// Exercise the cached plugin over stdio and a local HTTP fixture.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, cp, readFile, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'

const coreTools = [
  'dsh_status', 'dsh_task_submit', 'dsh_task_get', 'dsh_task_answer', 'dsh_task_cancel', 'dsh_task_reconcile', 'dsh_task_retry',
]
const fullTools = [...coreTools,
  'dsh_task_orchestrate', 'dsh_task_repair_node', 'dsh_task_list', 'dsh_task_events', 'dsh_task_preview',
  'dsh_task_wait', 'dsh_task_await', 'dsh_task_observe', 'dsh_task_maintenance_status', 'dsh_task_maintenance_begin',
  'dsh_task_maintenance_end', 'dsh_execute', 'dsh_answer',
]
const panel = 'dsh_task_panel'
const mimeType = 'text/html;profile=mcp-app'
const uri = 'ui://dsh-bridge/task.html'
const token = 'isolated-test-only'
const submit = { goal: 'Implement the requested change', idempotencyKey: 'fixture' }
const read = result => JSON.parse(result.content[0].text)

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-public-plugin-'))
  const cache = join(dir, 'cache with spaces')
  const home = join(dir, 'isolated-user')
  const children = []
  let server
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill()
      await exited
    }
    if (server) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await mkdir(cache)
  await mkdir(home)
  for (const name of ['bin', 'lib', 'docs', 'package.json', '.mcp.json', '.codex-plugin', 'skills']) {
    await cp(new URL('../' + name, import.meta.url), join(cache, name), { recursive: true })
  }
  const config = JSON.parse(await readFile(join(cache, '.mcp.json'), 'utf8')).mcpServers.dsh_bridge
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: home }
  for (const key of Object.keys(env)) if (key.startsWith('DSH_BRIDGE_')) delete env[key]

  async function connect({ args = [], profile, ui = false } = {}) {
    const child = spawn(process.execPath, [...config.args, ...args], {
      cwd: resolve(cache, config.cwd), env: { ...env, ...(profile === undefined ? {} : { DSH_BRIDGE_TOOL_PROFILE: profile }) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(child)
    let stderr = ''
    let id = 0
    const pending = new Map()
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('exit', () => {
      for (const request of pending.values()) {
        clearTimeout(request.timer)
        request.reject(new Error('MCP exited: ' + stderr))
      }
      pending.clear()
    })
    createInterface({ input: child.stdout }).on('line', line => {
      const frame = JSON.parse(line)
      const request = pending.get(frame.id)
      if (!request) return
      clearTimeout(request.timer)
      pending.delete(frame.id)
      request.resolve(frame)
    })
    const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error('MCP timeout: ' + stderr))
      }, 10000)
      pending.set(requestId, { resolve, reject, timer })
      send({ id: requestId, method, params })
    })
    const initialize = await rpc('initialize', {
      protocolVersion: '2025-06-18', clientInfo: { name: 'cache-smoke', version: '1' },
      capabilities: ui ? { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [mimeType] } } } : {},
    })
    assert.ok(initialize.result, JSON.stringify(initialize.error))
    send({ method: 'notifications/initialized' })
    return {
      initialize: initialize.result,
      rpc,
      async call(name, args = {}) {
        const frame = await rpc('tools/call', { name, arguments: args })
        assert.equal(frame.error, undefined, JSON.stringify(frame.error))
        return frame.result
      },
      tools: async () => (await rpc('tools/list')).result.tools,
      lastId: () => id,
      cancel: requestId => send({ method: 'notifications/cancelled', params: { requestId } }),
      stderr: () => stderr,
    }
  }

  const task = { taskId: 'task-fixture', activeRunId: 'run-fixture', state: 'QUEUED', goal: 'private context', run: {} }
  const requests = []
  const controls = { observedState: 'SUCCEEDED', waitExpiries: 0 }
  const resultRun = {
    result: { text: 'Saved output.html', stopReason: 'completed' },
    verification: { status: 'not_configured', artifacts: [{ path: 'output.html', bytes: 42, hash: 'fixture-hash' }] },
    timing: { executionMs: 42 }, usage: { status: 'unknown' },
  }
  async function publish() {
    server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer ' + token)
      let data = ''
      for await (const chunk of req) data += chunk
      const input = data ? JSON.parse(data) : null
      requests.push(input)
      let reply = { ok: true, pid: 1, sessions: 0, version: 'test-fixture' }
      if (input?.action === 'await' && controls.onAwait) {
        controls.onAwait()
        return
      }
      if (req.url === '/api/dsh-codex-bridge.v3.execute') {
        assert.equal(req.method, 'POST')
        reply = { ok: true, sessionId: 'legacy-session', stopReason: 'completed', text: 'Legacy execution completed' }
      } else if (['await', 'wait'].includes(input?.action)) {
        const expired = controls.waitExpiries > 0
        if (expired) controls.waitExpiries--
        const reason = controls.observationReason ?? (expired ? 'wait-expired' : 'settled-or-input')
        const state = expired ? 'RUNNING' : controls.observedState
        reply = { ok: true, value: { reason, task: { ...task, state, run: state === 'WAITING_INPUT' ? { question: { requestId: 'current-question' } } : resultRun } } }
      } else if (input) {
        if (['cancel', 'reconcile'].includes(input.action) && input.runId !== undefined && input.runId !== task.activeRunId) {
          res.statusCode = 409
          reply = { ok: false, error: 'run-mismatch', message: '任务已切换到新的运行，当前操作已取消。' }
        } else {
          const value = ['answer', 'reconcile'].includes(input.action) ? { ...task, state: 'RUNNING' } : task
          reply = { ok: true, value }
        }
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(reply))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const data = join(home, '.dsh/codex-bridge')
    await mkdir(data, { recursive: true })
    await writeFile(join(data, 'http-token'), token)
    await writeFile(join(data, 'dsh-origin.json'), JSON.stringify({ version: 1, origin: 'http://127.0.0.1:' + server.address().port }))
  }
  return { cache, config, connect, publish, task, requests, controls, resultRun }
}

function assertToolList(tools, names, { ui = false, defaultDelivery = 'background' } = {}) {
  assert.deepEqual(tools.map(tool => tool.name).sort(), names.slice().sort())
  for (const tool of tools) {
    const submission = ['dsh_task_submit', 'dsh_task_orchestrate'].includes(tool.name)
    const continuation = ['dsh_task_answer', 'dsh_task_reconcile'].includes(tool.name)
    if (submission) {
      const properties = tool.inputSchema.properties
      assert.deepEqual(properties.delivery.enum, ['background', 'wait'])
      assert.equal(properties.delivery.default, defaultDelivery)
      assert.equal(properties.waitRequest, undefined)
    }
    if (continuation) {
      assert.deepEqual(tool.inputSchema.properties.delivery.enum, ['background', 'wait'])
      assert.ok(!tool.inputSchema.required.includes('delivery'))
    }
    if (['dsh_task_cancel', 'dsh_task_reconcile'].includes(tool.name)) {
      assert.equal(tool.inputSchema.properties.runId.type, 'string')
      assert.ok(!tool.inputSchema.required.includes('runId'))
    }
    if (coreTools.includes(tool.name)) assert.equal(tool.annotations.readOnlyHint, ['dsh_status', 'dsh_task_get'].includes(tool.name))
    assert.deepEqual(tool._meta?.ui, ui && (submission || tool.name === panel) ? { resourceUri: uri, preferredModelDisplayMode: 'inline' } : undefined)
  }
}

function assertCard(result, task, state = task.state) {
  assert.deepEqual(result._meta, { ui: { resourceUri: uri } })
  assert.equal(result.structuredContent.taskId, task.taskId)
  assert.equal(result.structuredContent.activeRunId, task.activeRunId)
  assert.equal(result.structuredContent.state, state)
}

test('cached plugin starts with the seven core tools and an isolated discovery directory', async t => {
  const f = await fixture(t)
  const market = JSON.parse(await readFile(new URL('../.agents/plugins/marketplace.json', import.meta.url), 'utf8'))
  assert.equal(market.plugins[0].source.path, '.')
  const plugin = JSON.parse(await readFile(join(f.cache, '.codex-plugin/plugin.json'), 'utf8'))
  assert.equal(plugin.version, '0.11.0')
  assert.match(plugin.interface.defaultPrompt.join(), /dsh_task_submit.*delivery=wait/)
  const skill = await readFile(join(f.cache, 'skills/dsh-execute/SKILL.md'), 'utf8')
  assert.match(skill, /delivery=background/)
  assert.match(skill, /delivery=wait/)
  assert.doesNotMatch(skill, /waitRequest|delivery=conversation|functions\.exec/)
  assert.equal(f.config.command, 'node')
  assert.equal(f.config.cwd, '.')
  assert.deepEqual(f.config.args, ['./bin/mcp-server.mjs'])
  assert.equal(f.config.default_tools_approval_mode, undefined)

  const client = await f.connect()
  assert.equal(client.initialize.serverInfo.version, plugin.version)
  assert.equal(client.initialize.capabilities.resources, undefined)
  assertToolList(await client.tools(), coreTools)
  assert.equal((await client.call('dsh_status')).isError, true)
  await f.publish()
  assert.deepEqual(read(await client.call('dsh_status')).mcp, {
    version: plugin.version, toolProfile: 'core', defaultDelivery: 'background', taskCardSupported: false, resultWaitMs: 585000,
  })
  assert.ok(!client.stderr().includes(token))
})

test('full profile exposes workflow, maintenance and legacy tools, with CLI over environment', async t => {
  const f = await fixture(t)
  await f.publish()
  const full = await f.connect({ args: ['--tool-profile', 'full', '--default-delivery', 'wait'], profile: 'core', ui: true })
  assertToolList(await full.tools(), [...fullTools, panel], { ui: true, defaultDelivery: 'wait' })
  assert.deepEqual(read(await full.call('dsh_status')).mcp, {
    version: '0.11.0', toolProfile: 'full', defaultDelivery: 'wait', taskCardSupported: true, resultWaitMs: 585000,
  })
  const waited = await full.call('dsh_task_submit', submit)
  assertCard(waited, f.task, 'SUCCEEDED')
  assert.equal(read(waited).handoff.delivery, 'wait')
  const fromEnv = await f.connect({ profile: 'full' })
  assertToolList(await fromEnv.tools(), fullTools)
  for (const [options, message] of [
    [{ args: ['--tool-profile', 'unknown'], profile: 'full' }, /--tool-profile.*core.*full/],
    [{ profile: 'unknown' }, /DSH_BRIDGE_TOOL_PROFILE.*core.*full/],
    [{ args: ['--default-delivery', 'unknown'] }, /--default-delivery.*background.*wait/],
  ]) {
    const invalid = await f.connect(options)
    assertToolList(await invalid.tools(), coreTools)
    assert.match(invalid.stderr(), message)
    const before = f.requests.length
    assert.equal(read(await invalid.call('dsh_task_submit', submit)).handoff.delivery, 'background')
    assert.deepEqual(f.requests.slice(before), [{ ...submit, action: 'submit' }])
  }
  for (const [legacy, normalized] of [['return', 'wait'], ['live', 'background'], ['conversation', 'background']]) {
    const client = await f.connect({ args: ['--default-delivery', legacy] })
    assertToolList(await client.tools(), coreTools, { defaultDelivery: normalized })
    assert.equal(read(await client.call('dsh_task_submit', submit)).handoff.delivery, normalized)
  }
})

test('background returns a compact receipt or a full snapshot, with task cards when supported', async t => {
  const f = await fixture(t)
  await f.publish()
  for (const ui of [false, true]) {
    const client = await f.connect({ ui })
    assertToolList(await client.tools(), ui ? [...coreTools, panel] : coreTools, { ui })
    const resources = (await client.rpc('resources/list')).result.resources
    if (ui) {
      assert.deepEqual(client.initialize.capabilities.resources, {})
      assert.equal(resources[0].uri, uri)
      const [resource] = (await client.rpc('resources/read', { uri })).result.contents
      assert.equal(resource.mimeType, mimeType)
      assert.match(resource.text, /ui\/notifications\/tool-result/)
      assert.ok((await client.rpc('resources/read', { uri: 'ui://other/task.html' })).error)
    } else {
      assert.deepEqual(resources, [])
      assert.ok((await client.rpc('resources/read', { uri })).error)
    }
    f.task.state = 'QUEUED'
    const before = f.requests.length
    for (const args of [submit, { ...submit, delivery: 'live' }, { ...submit, delivery: 'conversation', waitRequest: '等它做完再告诉我' }]) {
      const result = await client.call('dsh_task_submit', args)
      assert.deepEqual(read(result), {
        taskId: f.task.taskId, activeRunId: f.task.activeRunId, state: 'QUEUED',
        handoff: { delivery: 'background', workbench: 'DSH → Codex → 任务 → 按编号打开', accepted: true, next: ui ? 'show-task-card' : 'return-receipt' },
      })
      if (ui) assertCard(result, f.task)
      else {
        assert.equal(result._meta, undefined)
        assert.equal(result.structuredContent, undefined)
      }
    }
    assert.deepEqual(f.requests.slice(before), Array(3).fill({ ...submit, action: 'submit' }))
    const full = await client.call('dsh_task_submit', { ...submit, detail: 'full' })
    assert.deepEqual(read(full), f.task)
    if (ui) assertCard(full, f.task)
    f.task.state = 'REVIEW_REQUIRED'
    const terminal = await client.call('dsh_task_submit', submit)
    assert.equal(read(terminal).handoff.next, 'deliver-result')
    if (ui) assertCard(await client.call(panel, { taskId: f.task.taskId }), f.task)
  }
})

test('wait returns actionable and terminal states, and answer and reconcile resume the same run', async t => {
  const f = await fixture(t)
  await f.publish()
  const plain = await f.connect()
  f.controls.waitExpiries = 1
  const completed = await plain.call('dsh_task_submit', { ...submit, delivery: 'return', waitRequest: 'legacy-only text' })
  assert.equal(completed.structuredContent, undefined)
  assert.equal(read(completed).handoff.delivery, 'wait')
  assert.equal(read(completed).observation.httpAwaitCalls, 2)
  assert.deepEqual(f.requests.map(request => request.action), ['submit', 'await', 'await'])
  assert.deepEqual(f.requests[0], { ...submit, action: 'submit' })
  assert.ok(f.requests.every(request => !Object.hasOwn(request, 'waitRequest')))

  const client = await f.connect({ ui: true })
  const credentials = { taskId: f.task.taskId, runId: f.task.activeRunId }
  for (const state of ['WAITING_INPUT', 'WAITING_APPROVAL', 'WORKFLOW_PAUSED', 'RECONCILING']) {
    f.controls.observedState = state
    const waiting = await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
    assert.equal(read(waiting).handoff.next, 'handle-action')
    assertCard(waiting, f.task, state)
    if (state !== 'WAITING_INPUT' && state !== 'RECONCILING') continue
    f.controls.observedState = 'SUCCEEDED'
    const before = f.requests.length
    const action = state === 'WAITING_INPUT' ? 'answer' : 'reconcile'
    const args = action === 'answer' ? { ...credentials, requestId: read(waiting).question.requestId, answers: [] } : { taskId: f.task.taskId }
    const settled = await client.call('dsh_task_' + action, args)
    const result = read(settled)
    assert.equal(result.handoff.next, 'deliver-result')
    assert.equal(result.executionCompleted, true)
    assert.equal(result.verification, 'not_configured')
    assert.match(result.text, /output\.html/)
    assertCard(settled, f.task, 'SUCCEEDED')
    assert.deepEqual(f.requests.slice(before).map(input => input.action), [action, 'await'])
    assert.equal(f.requests.at(-1).runId, credentials.runId)
  }

  f.controls.observedState = 'RUNNING'
  f.controls.observationReason = 'observation-expired'
  const expired = await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  assert.equal(read(expired).reason, 'observation-expired')
  assert.equal(read(expired).handoff.next, 'return-receipt')
  assertCard(expired, f.task, 'RUNNING')

  const started = new Promise(resolve => { f.controls.onAwait = resolve })
  const before = f.requests.length
  const interrupted = client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  const requestId = client.lastId()
  await Promise.race([started, interrupted.then(() => { throw new Error('observation did not start') })])
  client.cancel(requestId)
  const result = await interrupted
  assert.equal(read(result).reason, 'observation-interrupted')
  assertCard(result, f.task)
  assert.deepEqual(f.requests.slice(before).map(input => input.action), ['submit', 'await'])
})

test('completed tasks include bounded results on wait, background and panel cards', async t => {
  const f = await fixture(t)
  await f.publish()
  const client = await f.connect({ ui: true })
  const text = 'Saved output.html\n' + 'x'.repeat(4000)
  f.resultRun.result.text = text

  const waited = await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  assert.deepEqual(waited.structuredContent, read(waited))
  const full = await client.call('dsh_task_submit', { ...submit, delivery: 'wait', detail: 'full' })
  assert.equal(read(full).run.result.text, text)
  assert.deepEqual(full.structuredContent, { ...waited.structuredContent, observation: full.structuredContent.observation })

  Object.assign(f.task, { state: 'SUCCEEDED', run: f.resultRun })
  const background = await client.call('dsh_task_submit', submit)
  const displayed = await client.call(panel, { taskId: f.task.taskId })
  assert.deepEqual(displayed.structuredContent, read(displayed))
  assert.deepEqual(displayed.structuredContent, background.structuredContent)
  for (const result of [waited, full, background, displayed]) {
    assertCard(result, f.task)
    const summary = result.structuredContent
    assert.equal(summary.text, text.slice(0, 4000))
    assert.equal(summary.textTruncated, true)
    assert.equal(summary.verification, 'not_configured')
    assert.equal(summary.executionCompleted, true)
    assert.deepEqual(summary.artifacts, f.resultRun.verification.artifacts)
    assert.deepEqual(summary.timing, f.resultRun.timing)
    assert.deepEqual(summary.usage, f.resultRun.usage)
    assert.equal(summary.handoff.next, 'deliver-result')
    assert.equal(summary.run, undefined)
    assert.equal(summary.goal, undefined)
  }
  assert.deepEqual(f.requests.map(input => input.action), ['submit', 'await', 'submit', 'await', 'submit', 'get'])
})

test('answer and reconcile accept per-call delivery overrides without sending delivery over HTTP', async t => {
  const f = await fixture(t)
  await f.publish()
  const client = await f.connect({ ui: true })
  const credentials = { taskId: f.task.taskId, runId: f.task.activeRunId }
  await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  for (const action of ['answer', 'reconcile']) {
    const tool = 'dsh_task_' + action
    const args = action === 'answer' ? { ...credentials, requestId: 'current-question', answers: [] } : credentials
    for (const delivery of ['background', 'live', 'conversation']) {
      const before = f.requests.length
      const result = read(await client.call(tool, { ...args, delivery }))
      assert.equal(result.state, 'RUNNING')
      assert.equal(result.activeRunId, credentials.runId)
      assert.deepEqual(f.requests.slice(before), [{ ...args, action }])
    }
    const before = f.requests.length
    assert.equal(read(await client.call(tool, args)).handoff.delivery, 'wait')
    assert.deepEqual(f.requests.slice(before).map(input => input.action), [action, 'await'])

    await client.call('dsh_task_submit', submit)
    const override = f.requests.length
    const result = read(await client.call(tool, { ...args, delivery: 'return' }))
    assert.equal(result.state, 'SUCCEEDED')
    assert.equal(result.handoff.delivery, 'wait')
    assert.deepEqual(f.requests.slice(override).map(input => input.action), [action, 'await'])
    assert.equal(read(await client.call(tool, args)).state, 'RUNNING')
    await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  }
  assert.ok(f.requests.every(input => !Object.hasOwn(input, 'delivery')))
})

test('cancel and reconcile forward the expected run ID and do not await a run mismatch', async t => {
  const f = await fixture(t)
  await f.publish()
  const client = await f.connect()
  await client.call('dsh_task_submit', { ...submit, delivery: 'wait' })
  for (const action of ['cancel', 'reconcile']) {
    const stale = { taskId: f.task.taskId, runId: 'old-run' }
    const expected = { ...stale, runId: f.task.activeRunId }
    const before = f.requests.length
    const rejected = await client.call('dsh_task_' + action, stale)
    assert.equal(rejected.isError, true)
    assert.match(rejected.content[0].text, /任务已切换到新的运行/)
    assert.deepEqual(f.requests.slice(before), [{ ...stale, action }])
    const result = await client.call('dsh_task_' + action, expected)
    assert.equal(result.isError, undefined)
    assert.equal(read(result).activeRunId, expected.runId)
    assert.deepEqual(f.requests[before + 1], { ...expected, action })
  }
})

test('core still routes hidden tools, and visual briefs are optional with field-level validation', async t => {
  const f = await fixture(t)
  await f.publish()
  const client = await f.connect()
  assertToolList(await client.tools(), coreTools)
  const beforeExecute = f.requests.length
  const legacy = await client.call('dsh_execute', { task: 'Legacy fixture request', timeoutMs: 1000, sessionId: 'legacy-session' })
  assert.equal(legacy.isError, undefined)
  assert.equal(legacy.content[0].text, 'Legacy execution completed')
  assert.match(legacy.content[1].text, /sessionId=legacy-session.*stopReason=completed/)
  const [execution] = f.requests.slice(beforeExecute)
  assert.match(execution.clientCallId, /^[0-9a-f-]{36}$/)
  const { clientCallId, ...postBody } = execution
  assert.deepEqual(postBody, { task: 'Legacy fixture request', timeoutMs: 1000, sessionId: 'legacy-session' })

  const visual = { ...submit, qualityProfile: 'visual', executionMode: 'direct' }
  const beforeVisual = f.requests.length
  const bare = await client.call('dsh_task_submit', { ...visual, delivery: 'wait' })
  assert.equal(read(bare).handoff.next, 'deliver-result')
  assert.deepEqual(f.requests[beforeVisual], { ...visual, action: 'submit' })

  await client.call('dsh_task_submit', { ...visual, visualBrief: { composition: '  Off-center subject  ', motion: '' } })
  assert.equal(f.requests.at(-1).executionMode, 'planned')
  assert.match(f.requests.at(-1).plan, /构图：Off-center subject/)
  assert.equal(f.requests.at(-1).visualBrief, undefined)
  await client.call('dsh_task_submit', { ...submit, executionMode: 'direct', review: true, visualBrief: { finish: '自由发挥', motion: 'tbd' } })
  assert.equal(f.requests.at(-1).executionMode, 'reviewed')
  assert.match(f.requests.at(-1).plan, /tbd[\s\S]*自由发挥/)

  const maxLengthBrief = 'x'.repeat(800)
  await client.call('dsh_task_submit', { ...visual, visualBrief: { finish: maxLengthBrief } })
  assert.ok(f.requests.at(-1).plan.includes(maxLengthBrief))
  const before = f.requests.length
  for (const visualBrief of [null, 'freeform', [], {}, { motion: '  ' }, { unknown: 'x' }, { motion: 0 }, { finish: 'x'.repeat(801) }]) {
    const invalid = await client.rpc('tools/call', { name: 'dsh_task_submit', arguments: { ...visual, visualBrief } })
    assert.equal(invalid.error.code, -32602)
    assert.match(invalid.error.message, /visualBrief/)
  }
  for (const delivery of ['unknown', '', null, 0]) {
    const invalid = await client.rpc('tools/call', { name: 'dsh_task_submit', arguments: { ...submit, delivery, waitRequest: 'must not leak' } })
    assert.equal(invalid.error.code, -32602)
    assert.match(invalid.error.message, /delivery.*background.*wait/)
  }
  assert.equal(f.requests.length, before)

  const parent = await client.call('dsh_task_orchestrate', {
    ...submit, delivery: 'wait', waitRequest: 'legacy orchestration text',
    nodes: [{ id: 'art', goal: 'Create the layout', writePaths: ['scene.html'], plan: 'Keep the original palette.', visualBrief: { composition: 'Center the subject' } }],
  })
  assert.equal(read(parent).handoff.next, 'deliver-result')
  assert.match(f.requests[before].nodes[0].plan, /Keep the original palette\.[\s\S]*Center the subject/)
  assert.equal(f.requests[before].nodes[0].visualBrief, undefined)
  assert.deepEqual(f.requests.slice(before).map(request => request.action), ['orchestrate', 'await'])
  assert.ok(f.requests.slice(before).every(request => !Object.hasOwn(request, 'waitRequest')))

  const args = { taskId: f.task.taskId, runId: f.task.activeRunId }
  for (const name of ['dsh_task_wait', 'dsh_task_await', 'dsh_task_observe']) {
    assert.equal(read(await client.call(name, args)).task.state, 'SUCCEEDED')
  }
  assert.deepEqual(f.requests.slice(-3).map(request => request.action), ['wait', 'await', 'await'])
})
