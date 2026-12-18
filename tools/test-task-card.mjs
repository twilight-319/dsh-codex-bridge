import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Script } from 'node:vm'
import { createQuestionRelay } from '../lib/question-relay.js'

const html = readFileSync(new URL('../lib/task-card.html', import.meta.url), 'utf8')
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
const taskId = 'task-fixture'
const activeRunId = 'run-fixture'
const payload = '<img src=x onerror=alert(1)>'
const snapshot = (state = 'RUNNING', extra = {}) => ({ taskId, activeRunId, state, ...extra })
const toolResult = task => ({ content: [{ type: 'text', text: JSON.stringify(task) }] })
const toolError = message => ({ content: [{ type: 'text', text: message }], isError: true })

class Events {
  listeners = new Map()

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  dispatch(type, properties = {}) {
    const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true }, ...properties }
    for (const listener of this.listeners.get(type) ?? []) listener(event)
    return event
  }
}

class Element extends Events {
  children = []
  parent = null
  hidden = false
  disabled = false
  checked = false
  value = ''
  attributes = new Map()

  constructor(tag, document) {
    super()
    this.tag = tag
    this.document = document
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
    if (name === 'id' || name === 'type') this[name] = String(value)
    if (name === 'hidden' || name === 'disabled') this[name] = true
  }

  appendChild(child) {
    if (child.tag === '#fragment') {
      for (const node of [...child.children]) this.appendChild(node)
    } else {
      child.remove()
      child.parent = this
      this.children.push(child)
    }
    return child
  }

  remove() {
    if (!this.parent) return
    if (this === this.document.activeElement || this.find(node => node === this.document.activeElement).length) {
      this.document.activeElement = this.document.body
    }
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = null
  }

  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove()
    for (const child of children) this.appendChild(child)
  }

  get textContent() { return this.children.map(node => node.textContent).join('') }
  set textContent(value) { this.replaceChildren(new Text(String(value))) }

  find(predicate) {
    const elements = this.children.filter(node => node instanceof Element)
    return elements.flatMap(node => [...(predicate(node) ? [node] : []), ...node.find(predicate)])
  }

  get visible() { return !this.hidden && (this.parent?.visible ?? this === this.document.body) }

  focus() {
    if (this.visible && !this.disabled) this.document.activeElement = this
  }

  click() {
    if (this.disabled || !this.visible) return
    this.focus()
    if (this.tag === 'input' && this.type === 'radio') {
      for (const input of this.document.body.find(node => node.type === 'radio' && node.name === this.name)) {
        input.checked = input === this
      }
    } else if (this.tag === 'input' && this.type === 'checkbox') {
      this.checked = !this.checked
    }
    const click = this.dispatch('click')
    if (this.tag !== 'button' || this.type !== 'submit' || click.defaultPrevented) return
    let form = this.parent
    while (form && form.tag !== 'form') form = form.parent
    assert.ok(form, 'the submit button belongs to a form')
    assert.equal(form.dispatch('submit', { submitter: this }).defaultPrevented, true, 'prevent native submission')
  }
}

class Text {
  parent = null
  constructor(value) { this.textContent = value }
  remove() {
    if (!this.parent) return
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = null
  }
}

function cardDom() {
  const document = new Events()
  document.hidden = false
  document.createElement = tag => new Element(tag, document)
  document.createDocumentFragment = () => document.createElement('#fragment')
  document.body = document.createElement('body')
  document.activeElement = document.body
  document.getElementById = id => document.body.find(node => node.id === id)[0] ?? null
  document.querySelector = tag => document.body.find(node => node.tag === tag)[0] ?? null

  // Only parse the static markup. Dynamic strings must go through textContent.
  const mainMarkup = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i)?.[0]
  assert.ok(mainMarkup, 'task card has a main element')
  const stack = [document.body]
  for (const token of mainMarkup.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g)) {
    if (token.startsWith('<!--')) continue
    if (token.startsWith('</')) {
      assert.equal(stack.pop().tag, token.slice(2, -1).trim(), 'balanced static markup')
    } else if (token.startsWith('<')) {
      const [, tag, attrs] = token.match(/^<([\w-]+)([^>]*)>$/)
      const node = document.createElement(tag)
      for (const [, name, value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, value ?? '')
      stack.at(-1).appendChild(node)
      stack.push(node)
    } else {
      stack.at(-1).appendChild(new Text(token))
    }
  }
  assert.equal(stack.length, 1)
  return document
}

function clock() {
  const timers = new Map()
  let now = 0
  let nextId = 0
  return {
    setTimeout(callback, delay) {
      const id = ++nextId
      timers.set(id, { callback, due: now + delay })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    get size() { return timers.size },
    async advance(duration) {
      const end = now + duration
      while (true) {
        const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0]
        if (!next || next[1].due > end) break
        const [id, { due, callback }] = next
        now = due
        timers.delete(id)
        callback()
        await setImmediate()
      }
      now = end
    },
  }
}

function loadCard() {
  const document = cardDom()
  const window = new Events()
  const time = clock()
  const frames = []
  const copied = []
  const navigator = { onLine: true, clipboard: { async writeText(text) { copied.push(text) } } }
  const parent = { postMessage(message) { frames.push(structuredClone(message)) } }
  const main = document.querySelector('main')
  let bounds = { width: 380.1, height: 120.4 }
  main.getBoundingClientRect = () => bounds
  let resizeObserver
  class ResizeObserver {
    constructor(callback) { this.callback = callback }
    observe(element) { assert.equal(element, main); resizeObserver = this }
    disconnect() { if (resizeObserver === this) resizeObserver = undefined }
  }
  new Script(scripts[0][2], { filename: 'lib/task-card.html' }).runInNewContext({
    document, window, parent, ResizeObserver, setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
    navigator,
  }, { timeout: 1000 })

  const byId = id => {
    const node = document.getElementById(id)
    assert.ok(node, `expected #${id} in the card`)
    return node
  }
  const calls = () => frames.filter(frame => frame.method === 'tools/call')
  async function receive(frame, source = parent) {
    window.dispatch('message', { source, data: structuredClone({ jsonrpc: '2.0', ...frame }) })
    await setImmediate()
  }
  return {
    byId, document, frames, calls, time, receive, copied,
    click(id) { byId(id).click() },
    reply(request, result) { return receive({ id: request.id, result }) },
    async ready(hostCapabilities = { serverTools: {} }) {
      await receive({ id: frames[0].id, result: {
        protocolVersion: '2026-01-26', hostInfo: { name: 'Fixture host', version: '1' }, hostCapabilities,
      } })
    },
    async receipt(task = snapshot('QUEUED')) {
      const { taskId, activeRunId, state } = task
      await receive({ method: 'ui/notifications/tool-result', params: {
        ...toolResult(task), structuredContent: { taskId, activeRunId, state },
        _meta: { ui: { resourceUri: 'ui://dsh-bridge/task.html' } },
      } })
    },
    expectCall(name, args) {
      const frame = calls().at(-1)
      assert.ok(Number.isInteger(frame?.id), `expected an RPC request for ${name}`)
      assert.deepEqual(frame, { jsonrpc: '2.0', id: frame.id, method: 'tools/call', params: { name, arguments: args } })
      return frame
    },
    async pollResult(task) { await this.reply(this.expectCall('dsh_task_get', { taskId }), toolResult(task)) },
    resize(width, height) {
      bounds = { width, height }
      resizeObserver?.callback([{ target: main, contentRect: bounds }], resizeObserver)
    },
    async setHidden(value) {
      document.hidden = value
      document.dispatch('visibilitychange')
      await time.advance(0)
    },
    async setOnline(value) {
      navigator.onLine = value
      window.dispatch(value ? 'online' : 'offline')
      await time.advance(0)
    },
  }
}

async function openCard(task) {
  const card = loadCard()
  await card.ready()
  await card.receipt()
  await card.pollResult(task)
  return card
}

function fields(card) {
  const fieldsets = card.byId('question-form').find(node => node.tag === 'fieldset')
  return fieldsets.map(fieldset => ({
    fieldset, inputs: fieldset.find(node => node.tag === 'input'), textarea: fieldset.find(node => node.tag === 'textarea')[0],
  }))
}

function assertLiteral(node, value) {
  assert.equal(node.textContent, value)
  assert.deepEqual(node.find(() => true), [], 'untrusted content must produce only text nodes')
}

test('task card loads a single inline script and uses no HTML injection sinks or external resources', () => {
  assert.equal(scripts.length, 1)
  assert.doesNotMatch(scripts[0][1], /\bsrc\s*=/i)
  assert.doesNotMatch(html, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*(?:\.\s*write(?:ln)?\b|\[\s*['"]write(?:ln)?['"]\s*\])/i)
  assert.doesNotMatch(html, /\b(?:https?|wss?|ftp):\/\/|(?:['"(=]\s*\/\/[\w.]|\b(?:src|srcset|href)\s*=|@import\b|\burl\s*\()/i)
})

test('MCP Apps initializes, replies to ping and reports deduplicated size changes', async () => {
  const card = loadCard()
  const [init] = card.frames
  assert.deepEqual(init, { jsonrpc: '2.0', id: init.id, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'DSH 任务', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  } })
  await card.receive({ id: init.id, result: {} }, {})
  assert.equal(card.frames.length, 1, 'ignore initialization replies from outside the parent')
  await card.ready()
  const size = (width, height) => ({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width, height } })
  assert.deepEqual(card.frames.slice(1), [{ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, size(381, 121)])
  await card.receive({ id: 'host-ping', method: 'ping' })
  assert.deepEqual(card.frames.at(-1), { jsonrpc: '2.0', id: 'host-ping', result: {} })
  const before = card.frames.length
  card.resize(380.9, 120.9)
  card.resize(0, 130)
  assert.equal(card.frames.length, before)
  card.resize(380.9, 130.1)
  assert.deepEqual(card.frames.slice(before), [size(381, 131)])
})

test('receipt polls and renders result, status, metadata, artifacts and workflow output as text', async () => {
  const card = loadCard()
  await card.ready()
  await card.receipt()
  assert.equal(card.byId('state-text').textContent, '已排队')
  assert.equal(card.calls().length, 1)
  await card.pollResult(snapshot('SUCCEEDED', {
    verification: 'passed', timing: { totalMs: 2400 }, usage: { status: 'partial', modelCalls: 2, inputTokens: 1500, outputTokens: 25 },
    text: payload, textTruncated: true, artifacts: [{ path: payload, bytes: 2048 }], artifactsTruncated: true,
    workflow: { nodes: [{ id: payload, state: 'COMPLETED', error: { message: payload } }] },
  }))
  assert.equal(card.byId('state-text').textContent, '已完成')
  assert.equal(card.byId('task-id').textContent, taskId)
  assert.deepEqual(card.byId('meta-chips').children.map(node => node.textContent), [
    '验证已通过', '总耗时 2.4s', '调用 2 次', 'Token 入 1.5k / 出 25 (部分)',
  ])
  for (const id of ['meta-row', 'result-section', 'result-truncated', 'artifacts-section', 'nodes-section']) {
    assert.equal(card.byId(id).visible, true, `expected #${id} to be visible`)
  }
  assertLiteral(card.byId('result'), payload)
  assert.equal(card.byId('artifacts-title').textContent, '产物文件（1+）')
  const [artifactPath, artifactSize] = card.byId('artifacts').children[0].children
  assertLiteral(artifactPath, payload)
  assert.equal(artifactSize.textContent, '2.0 KB')
  assertLiteral(card.byId('nodes').find(node => node.tag === 'code')[0], payload)
  assertLiteral(card.byId('nodes').find(node => node.className === 'node-error')[0], payload)
  await card.time.advance(120000)
  assert.equal(card.calls().length, 1, 'terminal states stop background polls')
})

test('same-request polling preserves the question DOM, focus and draft, and submits a relay-valid answer with an explicit skip', async t => {
  let onQuestion
  const relay = createQuestionRelay({ ctx: { on(_event, handler) { onQuestion = handler } }, isBridgeSession: id => id === 'session-fixture' })
  t.after(() => relay.dispose())
  const held = onQuestion({ agent: { id: 'session-fixture' }, questions: [
    { id: 'single', question: 'Choose a color', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Green' }] },
    { id: 'multi', question: payload, multiSelect: true, options: [{ label: payload, description: payload }, { label: 'SVG' }] },
    { id: 'skip', question: 'Anything else?' },
  ] })
  void held.catch(() => {}) // Disposal releases the relay even when an assertion fails.
  const question = relay.questionFor('session-fixture')
  question.questions[0].multiSelect = false
  const waiting = snapshot('WAITING_INPUT', { question })
  const card = await openCard(waiting)
  const [single, multi, skip] = fields(card)
  assert.equal(card.byId('question-panel').visible, true)
  assert.deepEqual(single.inputs.map(input => input.type), ['radio', 'radio'])
  assert.deepEqual(multi.inputs.map(input => input.type), ['checkbox', 'checkbox'])
  assert.equal(skip.inputs.length, 0)
  const [label, description] = multi.fieldset.find(node => ['option-label', 'option-desc'].includes(node.className))
  assertLiteral(label, payload)
  assertLiteral(description, payload)
  single.inputs[0].click()
  single.inputs[1].click()
  assert.deepEqual(single.inputs.map(input => input.checked), [false, true])
  for (const input of multi.inputs) input.click()
  skip.textarea.value = '  '
  const draft = `  keep this draft ${payload}\nsecond line  `
  multi.textarea.value = draft
  multi.textarea.focus()

  await card.time.advance(12000)
  assert.equal(card.calls().length, 2, 'the repeat read was a scheduled background poll')
  await card.pollResult({ ...waiting, timing: { executionMs: 12400 } })
  assert.equal(card.byId('meta-chips').textContent, '执行 12s', 'the newer snapshot was applied')
  const refreshed = fields(card)
  for (const [index, previous] of [single, multi, skip].entries()) {
    assert.equal(refreshed[index].fieldset, previous.fieldset)
    assert.equal(refreshed[index].textarea, previous.textarea)
    for (const [i, input] of previous.inputs.entries()) assert.equal(refreshed[index].inputs[i], input)
  }
  assert.equal(card.document.activeElement, multi.textarea)
  assert.equal(multi.textarea.value, draft)
  assert.deepEqual(single.inputs.map(input => input.checked), [false, true])
  assert.deepEqual(multi.inputs.map(input => input.checked), [true, true])

  card.click('answer-submit')
  const answers = [{ id: 'single', selected: ['Green'] }, { id: 'multi', selected: [payload, 'SVG'], custom: draft }, { id: 'skip', selected: [] }]
  const answerRequest = card.expectCall('dsh_task_answer', { taskId, runId: activeRunId, requestId: question.requestId, answers, delivery: 'background' })
  card.click('answer-submit')
  assert.equal(card.calls().length, 3, 'an in-flight answer cannot be submitted twice')
  const args = answerRequest.params.arguments
  relay.answer('session-fixture', args.requestId, args.answers)
  assert.deepEqual(await held, { answers })
  await card.reply(answerRequest, toolResult(snapshot()))
  assert.equal(card.byId('question-panel').visible, false)
  assert.equal(card.byId('state-text').textContent, '执行中')
})

const waitingFor = (requestId, question = 'Choose an option') => snapshot('WAITING_INPUT', {
  question: { requestId, questions: [{ id: 'choice', question, multiSelect: false, options: [{ label: 'A' }] }] },
})

test('a follow-up request replaces the form and submits only the new request and answers', async () => {
  const card = await openCard(waitingFor('first'))
  const [previous] = fields(card)
  previous.inputs[0].click()
  previous.textarea.focus()
  previous.textarea.value = 'old draft'
  await card.time.advance(12000)
  await card.pollResult(waitingFor('second', 'A follow-up question'))
  const [current] = fields(card)
  assert.equal(previous.fieldset.parent, null)
  assert.notEqual(current.fieldset, previous.fieldset)
  assert.notEqual(card.document.activeElement, previous.textarea)
  assert.match(current.fieldset.textContent, /A follow-up question/)
  assert.equal(current.textarea.value, '')
  assert.equal(current.inputs[0].checked, false)
  card.click('answer-submit')
  const answer = card.expectCall('dsh_task_answer', { taskId, runId: activeRunId, requestId: 'second', answers: [{ id: 'choice', selected: [] }], delivery: 'background' })
  await card.reply(answer, toolResult(snapshot()))
})

test('unchanged reads back off to 60 seconds and a revision change restores the short interval', async () => {
  const running = snapshot('RUNNING', { revision: 1 })
  const card = await openCard(running)
  let count = 1
  for (const delay of [12000, 24000, 48000, 60000, 60000]) {
    await card.time.advance(delay - 1)
    assert.equal(card.calls().length, count)
    await card.time.advance(1)
    assert.equal(card.calls().length, ++count)
    await card.pollResult(running)
  }
  await card.time.advance(60000)
  assert.equal(card.calls().length, ++count)
  await card.pollResult(snapshot('WAITING_APPROVAL', { revision: 2 }))
  assert.match(card.byId('notice-text').textContent, /待你审批/)
  await card.time.advance(12000)
  assert.equal(card.calls().length, ++count)
  await card.pollResult(snapshot('WAITING_APPROVAL', { revision: 2 }))
  card.click('refresh')
  assert.equal(card.calls().length, ++count)
  await card.pollResult(snapshot('SUCCEEDED', { revision: 3 }))
  await card.setOnline(false)
  await card.setOnline(true)
  await card.setHidden(true)
  await card.setHidden(false)
  await card.time.advance(120000)
  assert.equal(card.calls().length, count, 'terminal cards stop automatic reads')
})

test('initialization and status errors recover with bounded read-only retry', async () => {
  const card = loadCard()
  await card.receipt(waitingFor('request'))
  await card.receive({ id: card.frames[0].id, error: { code: -32603, message: 'host offline' } })
  assert.match(card.byId('state-text').textContent, /等待补充/)
  assert.match(card.byId('error-text').textContent, /无法连接/)
  await card.time.advance(14999)
  assert.equal(card.frames.filter(frame => frame.method === 'ui/initialize').length, 1)
  await card.time.advance(1)
  const second = card.frames.filter(frame => frame.method === 'ui/initialize').at(-1)
  assert.notEqual(second.id, card.frames[0].id)
  await card.reply(second, { hostCapabilities: { serverTools: {} } })
  for (const [index, delay] of [15000, 30000, 60000, 60000].entries()) {
    const get = card.expectCall('dsh_task_get', { taskId })
    await card.receive({ id: get.id, error: { code: -32603, message: 'DSH offline' } })
    await card.time.advance(delay - 1)
    assert.equal(card.calls().length, index + 1)
    await card.time.advance(1)
    assert.equal(card.calls().length, index + 2)
  }
  await card.pollResult(waitingFor('request'))
  assert.equal(card.byId('error-banner').visible, false)
  assert.match(card.byId('notice-text').textContent, /待你回答/)
  assert.equal(card.frames.filter(frame => frame.method === 'ui/notifications/initialized').length, 1)
})

test('reconnect reads once and preserves the current question draft without replaying a write', async () => {
  const waiting = waitingFor('current-request')
  const card = await openCard(waiting)
  const [draft] = fields(card)
  draft.textarea.value = '未提交的草稿'
  draft.textarea.focus()
  await card.setOnline(false)
  assert.equal(card.byId('answer-submit').disabled, true)
  assert.match(card.byId('error-text').textContent, /网络连接已断开/)
  await card.time.advance(120000)
  assert.equal(card.calls().length, 1)
  await card.setOnline(true)
  assert.equal(card.calls().length, 2)
  await card.setHidden(true)
  await card.setHidden(false)
  await card.pollResult(waiting)
  await card.time.advance(0)
  assert.equal(card.calls().length, 2)
  assert.ok(card.calls().every(frame => frame.params.name === 'dsh_task_get'))
  assert.equal(card.document.activeElement, draft.textarea)
  assert.equal(fields(card)[0].textarea.value, '未提交的草稿')
  assert.equal(card.byId('answer-submit').disabled, false)
})

test('a status read superseded by an answer cannot restore the old question or stall the next read', async () => {
  const waiting = waitingFor('old-request')
  const card = await openCard(waiting)
  await card.time.advance(12000)
  const oldRead = card.expectCall('dsh_task_get', { taskId })
  card.click('answer-submit')
  const answer = card.expectCall('dsh_task_answer', {
    taskId, runId:activeRunId, requestId:'old-request', answers:[{id:'choice',selected:[]}], delivery:'background',
  })
  await card.reply(answer, toolResult(snapshot('RUNNING')))
  await card.time.advance(1500)
  assert.equal(card.calls().length, 3)
  await card.reply(oldRead, toolResult(waiting))
  await card.time.advance(0)
  assert.equal(card.byId('question-panel').visible, false)
  assert.equal(card.calls().length, 4)
  await card.pollResult(snapshot('RUNNING'))
})

test('cancel confirmation returns safely and dispatches exactly one cancel after confirmation', async () => {
  const card = await openCard(snapshot())
  card.click('cancel-trigger')
  assert.equal(card.calls().length, 1)
  assert.equal(card.byId('cancel-trigger').visible, false)
  assert.equal(card.byId('cancel-yes').visible, true)
  assert.equal(card.byId('cancel-yes').textContent, '确认取消')
  assert.equal(card.byId('cancel-no').textContent, '返回')
  card.click('cancel-no')
  assert.equal(card.byId('cancel-confirm').visible, false)
  assert.equal(card.document.activeElement, card.byId('cancel-trigger'))
  assert.equal(card.calls().length, 1)
  card.click('cancel-trigger')
  card.click('cancel-yes')
  const request = card.expectCall('dsh_task_cancel', { taskId, runId: activeRunId })
  card.click('cancel-yes')
  assert.equal(card.calls().length, 2)
  await card.reply(request, toolResult(snapshot('CANCEL_REQUESTED')))
  assert.equal(card.byId('cancel-confirm').visible, false)
  assert.equal(card.byId('cancel-trigger').visible, false)
  assert.match(card.byId('notice-text').textContent, /已提交取消请求/)
})

test('reconcile calls the original task and approval only offers native-session guidance', async () => {
  const card = await openCard(snapshot('RECONCILING'))
  assert.equal(card.byId('reconcile-btn').visible, true)
  card.click('reconcile-btn')
  await card.reply(
    card.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' }),
    toolResult(snapshot('SUCCEEDED', { executionCompleted: true, text: 'reconciled output' })),
  )
  assert.equal(card.byId('reconcile-btn').visible, false)
  assert.equal(card.byId('state-text').textContent, '已完成')
  assert.equal(card.byId('result').textContent, 'reconciled output')

  const approval = await openCard(snapshot('WAITING_APPROVAL'))
  assert.equal(approval.byId('notice-banner').visible, true)
  assert.equal(approval.byId('state-text').textContent, '等待审批')
  assert.match(approval.byId('notice-text').textContent, /前往 DSH 原生会话中处理审批/)
  assert.deepEqual(approval.document.body.find(node => node.tag === 'button' && node.visible).map(node => node.id).sort(),
    ['cancel-trigger', 'copy-id', 'refresh'])
  assert.equal(approval.calls().length, 1)
})

for (const reconnectBeforeReply of [true, false]) {
  const order = reconnectBeforeReply ? 'before' : 'after'
  test(`reconnecting ${order} a successful reconcile reply clears the disconnect alert and settles`, async () => {
    const card = await openCard(snapshot('RECONCILING'))
    card.click('reconcile-btn')
    const reconcile = card.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' })
    await card.setOnline(false)
    assert.match(card.byId('error-text').textContent, /网络连接已断开/)
    if (reconnectBeforeReply) await card.setOnline(true)

    await card.reply(reconcile, toolResult(snapshot('SUCCEEDED', { text: 'reconciled output' })))
    if (!reconnectBeforeReply) {
      assert.equal(card.byId('error-banner').visible, true, 'the card is still offline')
      await card.setOnline(true)
    }

    assert.equal(card.byId('state-text').textContent, '已完成')
    assert.equal(card.byId('result').textContent, 'reconciled output')
    assert.equal(card.byId('error-banner').visible, false)
    await card.time.advance(120000)
    assert.deepEqual(card.calls().map(call => call.params.name), ['dsh_task_get', 'dsh_task_reconcile'])
  })
}

test('a genuine reconcile error stays visible after reconnect and a terminal status read', async () => {
  const card = await openCard(snapshot('RECONCILING'))
  card.click('reconcile-btn')
  const reconcile = card.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' })
  await card.setOnline(false)
  await card.reply(reconcile, toolError('对账请求被拒绝'))
  await card.setOnline(true)
  await card.pollResult(snapshot('SUCCEEDED', { text: 'completed independently' }))
  await card.setOnline(false)
  await card.setOnline(true)

  assert.equal(card.byId('state-text').textContent, '已完成')
  assert.equal(card.byId('error-banner').visible, true)
  assert.equal(card.byId('error-text').textContent, '对账请求被拒绝')
  await card.time.advance(120000)
  assert.deepEqual(card.calls().map(call => call.params.name), ['dsh_task_get', 'dsh_task_reconcile', 'dsh_task_get'])
})

test('an activeRunId change discards stale controls and stops further polling', async () => {
  const card = await openCard(waitingFor('first'))
  card.click('cancel-trigger')
  await card.time.advance(12000)
  assert.equal(card.calls().length, 2)
  await card.pollResult(snapshot('RUNNING', { activeRunId: 'run-replacement', text: 'different run output' }))
  assert.equal(card.byId('notice-banner').visible, true)
  assert.match(card.byId('notice-text').textContent, /已有新的运行/)
  for (const id of ['question-panel', 'cancel-confirm', 'cancel-trigger', 'reconcile-btn', 'result-section']) {
    assert.equal(card.byId(id).visible, false, `stale task cannot use #${id}`)
  }
  await card.time.advance(120000)
  await card.setHidden(true)
  await card.setHidden(false)
  assert.equal(card.calls().length, 2)
})

test('visibility pauses and resumes polling, and teardown clears scheduled work and replies', async () => {
  const card = loadCard()
  await card.ready()
  await card.setHidden(true)
  await card.receipt()
  await card.time.advance(120000)
  assert.equal(card.calls().length, 0)
  await card.setHidden(false)
  assert.equal(card.calls().length, 1)
  await card.pollResult(snapshot())
  card.click('copy-id')
  await setImmediate()
  assert.deepEqual(card.copied, [taskId])
  assert.equal(card.time.size, 2, 'poll and copy feedback timers are scheduled')
  await card.receive({ method: 'ui/resource-teardown', id: 'host-close' })
  assert.deepEqual(card.frames.at(-1), { jsonrpc: '2.0', id: 'host-close', result: {} })
  assert.equal(card.time.size, 0)
  assert.equal(card.byId('refresh').disabled, true)
  assert.equal(card.byId('cancel-trigger').visible, false)
  const sent = card.frames.length
  card.resize(400, 300)
  card.click('refresh')
  await card.setHidden(true)
  await card.setHidden(false)
  await card.time.advance(120000)
  assert.equal(card.frames.length, sent)
})

test('teardown clears an in-flight task RPC deadline and ignores a late reply', async () => {
  const card = loadCard()
  await card.ready()
  await card.receipt()
  const request = card.expectCall('dsh_task_get', { taskId })
  assert.equal(card.time.size, 1, 'the host has not answered the poll')
  await card.receive({ method: 'ui/resource-teardown', id: 'host-close-pending' })
  assert.deepEqual(card.frames.at(-1), { jsonrpc: '2.0', id: 'host-close-pending', result: {} })
  const deadlinesAfterTeardown = card.time.size
  const sent = card.frames.length
  await card.reply(request, toolResult(snapshot('SUCCEEDED', { text: 'late output' })))
  await card.time.advance(120000)
  assert.equal(card.byId('result-section').visible, false)
  assert.equal(card.frames.length, sent)
  assert.equal(deadlinesAfterTeardown, 0)
})

test('teardown during handshake suppresses a subsequent initialized notification', async () => {
  const card = loadCard()
  await card.receive({ method: 'ui/resource-teardown', id: 'host-close-initialize' })
  assert.deepEqual(card.frames.at(-1), { jsonrpc: '2.0', id: 'host-close-initialize', result: {} })
  const sent = card.frames.length
  await card.ready()
  card.resize(400, 300)
  assert.deepEqual(card.frames.slice(sent), [], 'teardown is the final response during initialization')
})

test('get, answer and cancel errors appear inline and leave the card usable', async () => {
  const card = loadCard()
  const assertError = message => {
    assert.equal(card.byId('error-banner').visible, true)
    assert.equal(card.byId('error-banner').attributes.get('role'), 'alert')
    assertLiteral(card.byId('error-text'), message)
  }
  await card.ready()
  await card.receipt()
  const get = card.expectCall('dsh_task_get', { taskId })
  await card.receive({ id: get.id, error: { code: -32603, message: payload } })
  assertError(`暂时无法读取 DSH 状态：${payload}`)
  assert.equal(card.byId('error-retry').visible, true)
  card.click('error-retry')
  assert.equal(card.calls().length, 2)
  await card.pollResult(waitingFor('request'))
  assert.equal(card.byId('error-banner').visible, false)

  const [draft] = fields(card)
  draft.textarea.value = 'preserve this on error'
  const answerArgs = { taskId, runId: activeRunId, requestId: 'request', answers: [{ id: 'choice', selected: [], custom: draft.textarea.value }], delivery: 'background' }
  card.click('answer-submit')
  const answer = card.expectCall('dsh_task_answer', answerArgs)
  await card.reply(answer, toolError(payload))
  assertError(payload)
  assert.equal(card.byId('answer-submit').disabled, false)
  assert.equal(fields(card)[0].textarea, draft.textarea)
  assert.equal(draft.textarea.value, 'preserve this on error')
  card.click('error-retry')
  const retry = card.expectCall('dsh_task_answer', answerArgs)
  assert.notEqual(retry.id, answer.id)
  await card.reply(retry, toolResult(snapshot()))
  assert.equal(card.byId('error-banner').visible, false)

  card.click('cancel-trigger')
  card.click('cancel-yes')
  const cancel = card.expectCall('dsh_task_cancel', { taskId, runId: activeRunId })
  await card.reply(cancel, toolError(payload))
  assertError(payload)
  assert.equal(card.byId('cancel-no').disabled, false)
  card.click('cancel-no')
  card.click('error-dismiss')
  assert.equal(card.byId('cancel-confirm').visible, false)
  assert.equal(card.byId('error-banner').visible, false)
  assert.equal(card.byId('cancel-trigger').visible, true)
})

test('run-mismatch errors on cancel and reconcile trigger a refresh and settle onto the stale-run notice', async () => {
  const cancelCard = await openCard(snapshot('RUNNING'))
  cancelCard.click('cancel-trigger')
  cancelCard.click('cancel-yes')
  const cancelReq = cancelCard.expectCall('dsh_task_cancel', { taskId, runId: activeRunId })
  await cancelCard.reply(cancelReq, toolError('run-mismatch: expected run-fixture, got run-newer'))
  assert.equal(cancelCard.calls().length, 3, 'run-mismatch triggers an immediate dsh_task_get refresh')
  await cancelCard.pollResult(snapshot('RUNNING', { activeRunId: 'run-newer' }))
  assert.equal(cancelCard.byId('notice-banner').visible, true)
  assert.match(cancelCard.byId('notice-text').textContent, /已有新的运行/)
  assert.equal(cancelCard.byId('cancel-trigger').visible, false)
  assert.equal(cancelCard.byId('cancel-confirm').visible, false)
  await cancelCard.time.advance(120000)
  assert.equal(cancelCard.calls().length, 3)

  const reconcileCard = await openCard(snapshot('RECONCILING'))
  reconcileCard.click('reconcile-btn')
  const reconcileReq = reconcileCard.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' })
  await reconcileCard.reply(reconcileReq, toolError('该任务已有新的运行，无法对账旧运行'))
  assert.equal(reconcileCard.calls().length, 3, 'Chinese run-mismatch triggers an immediate dsh_task_get refresh')
  await reconcileCard.pollResult(snapshot('RUNNING', { activeRunId: 'run-newer' }))
  assert.equal(reconcileCard.byId('notice-banner').visible, true)
  assert.match(reconcileCard.byId('notice-text').textContent, /已有新的运行/)
  assert.equal(reconcileCard.byId('reconcile-btn').visible, false)
  await reconcileCard.time.advance(120000)
  assert.equal(reconcileCard.calls().length, 3)
})

test('minimal structuredContent never shadows rich content text and minimal-only terminal snapshots fetch summary once', async () => {
  const richTerminal = snapshot('SUCCEEDED', {
    executionCompleted: true,
    verification: 'passed',
    text: 'complete output body',
    artifacts: [{ path: 'out/report.md', bytes: 512 }],
  })

  // 1) tool-result with minimal structuredContent + rich content[0].text
  const receiptCard = loadCard()
  await receiptCard.ready()
  await receiptCard.receipt(richTerminal)
  assert.equal(receiptCard.byId('state-text').textContent, '已完成')
  assert.equal(receiptCard.byId('result').textContent, 'complete output body')
  assert.match(receiptCard.byId('meta-chips').textContent, /验证已通过/)
  assert.equal(receiptCard.byId('artifacts-section').visible, true)
  assert.equal(receiptCard.byId('artifacts').children.length, 1)
  await receiptCard.time.advance(120000)
  assert.equal(receiptCard.calls().length, 0, 'rich terminal receipt settles immediately without extra polling')

  // 2) action response with minimal structuredContent + rich content[0].text
  const actionCard = await openCard(snapshot('RECONCILING'))
  actionCard.click('reconcile-btn')
  const reconcileReq = actionCard.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' })
  await actionCard.reply(reconcileReq, {
    ...toolResult(richTerminal),
    structuredContent: { taskId, activeRunId, state: 'SUCCEEDED' },
  })
  assert.equal(actionCard.byId('state-text').textContent, '已完成')
  assert.equal(actionCard.byId('result').textContent, 'complete output body')
  assert.match(actionCard.byId('meta-chips').textContent, /验证已通过/)
  assert.equal(actionCard.byId('artifacts-section').visible, true)
  await actionCard.time.advance(120000)
  assert.equal(actionCard.calls().length, 2, 'rich terminal action settles without extra polling')

  // 3) minimal-only terminal receipt triggers one dsh_task_get to load complete bounded summary
  const minimalReceiptCard = loadCard()
  await minimalReceiptCard.ready()
  await minimalReceiptCard.receive({ method: 'ui/notifications/tool-result', params: {
    structuredContent: { taskId, activeRunId, state: 'SUCCEEDED' },
  } })
  assert.equal(minimalReceiptCard.byId('state-text').textContent, '已完成')
  assert.equal(minimalReceiptCard.calls().length, 1, 'minimal terminal receipt fetches full summary via dsh_task_get')
  await minimalReceiptCard.pollResult(richTerminal)
  assert.equal(minimalReceiptCard.byId('result').textContent, 'complete output body')
  assert.match(minimalReceiptCard.byId('meta-chips').textContent, /验证已通过/)
  assert.equal(minimalReceiptCard.byId('artifacts-section').visible, true)
  await minimalReceiptCard.time.advance(120000)
  assert.equal(minimalReceiptCard.calls().length, 1, 'settles after bounded summary loads')

  // 4) minimal-only terminal action response triggers one dsh_task_get before settling
  const minimalActionCard = await openCard(snapshot('RECONCILING'))
  minimalActionCard.click('reconcile-btn')
  const minRecReq = minimalActionCard.expectCall('dsh_task_reconcile', { taskId, runId: activeRunId, delivery: 'background' })
  await minimalActionCard.reply(minRecReq, { structuredContent: { taskId, activeRunId, state: 'SUCCEEDED' } })
  assert.equal(minimalActionCard.calls().length, 3, 'minimal terminal action fetches full summary via dsh_task_get')
  await minimalActionCard.pollResult(richTerminal)
  assert.equal(minimalActionCard.byId('result').textContent, 'complete output body')
  assert.equal(minimalActionCard.byId('artifacts-section').visible, true)
  await minimalActionCard.time.advance(120000)
  assert.equal(minimalActionCard.calls().length, 3)
})

test('host without serverTools capability switches to read-only receipt and makes zero tools/call requests', async () => {
  // Ordering A: ui/initialize resolves with { hostCapabilities: {} } before tool-result
  const card = loadCard()
  await card.ready({})
  await card.receipt(waitingFor('req-ro', 'Read-only question'))
  assert.equal(card.calls().length, 0)
  assert.equal(card.byId('notice-banner').visible, true)
  assert.match(card.byId('notice-text').textContent, /DSH → Codex → 任务 → 按编号打开/)
  for (const id of ['refresh', 'cancel-trigger', 'cancel-confirm', 'reconcile-btn', 'question-panel']) {
    assert.equal(card.byId(id).visible, false, `read-only host must hide #${id}`)
  }
  assert.equal(card.byId('copy-id').visible, true)
  assert.match(card.byId('result').textContent, /Read-only question/)
  await card.time.advance(120000)
  await card.setHidden(true)
  await card.setHidden(false)
  assert.equal(card.calls().length, 0, 'zero tools/call requests on read-only host')

  // Ordering B: tool-result arrives before ui/initialize resolves with { hostCapabilities: {} }
  const earlyReceiptCard = loadCard()
  await earlyReceiptCard.receipt(snapshot('QUEUED'))
  assert.equal(earlyReceiptCard.calls().length, 0, 'waits for ui/initialize before issuing tools/call')
  await earlyReceiptCard.ready({})
  assert.equal(earlyReceiptCard.byId('notice-banner').visible, true)
  assert.match(earlyReceiptCard.byId('notice-text').textContent, /DSH → Codex → 任务 → 按编号打开/)
  assert.equal(earlyReceiptCard.byId('refresh').visible, false)
  await earlyReceiptCard.time.advance(120000)
  assert.equal(earlyReceiptCard.calls().length, 0)

  // Ordering C: host omitting hostCapabilities fails closed to read-only receipt
  const omittedCard = loadCard()
  await omittedCard.receipt(snapshot('QUEUED'))
  assert.equal(omittedCard.calls().length, 0, 'waits for ui/initialize before polling')
  await omittedCard.receive({ id: omittedCard.frames[0].id, result: {
    protocolVersion: '2026-01-26', hostInfo: { name: 'Minimal host', version: '1' },
  } })
  assert.equal(omittedCard.calls().length, 0, 'missing hostCapabilities never calls server tools')
  assert.equal(omittedCard.byId('notice-banner').visible, true)
  assert.match(omittedCard.byId('notice-text').textContent, /DSH → Codex → 任务 → 按编号打开/)
  assert.equal(omittedCard.byId('refresh').visible, false)

  // Ordering D: tool-result before ui/initialize with advertised serverTools triggers deferred refresh
  const capableLateCard = loadCard()
  await capableLateCard.receipt(snapshot('QUEUED'))
  assert.equal(capableLateCard.calls().length, 0, 'still waits for ui/initialize before polling')
  await capableLateCard.ready({ serverTools: {} })
  assert.equal(capableLateCard.calls().length, 1, 'deferred refresh fires once serverTools is advertised')
  await capableLateCard.pollResult(snapshot('SUCCEEDED', { text: 'advertised ok' }))
  assert.equal(capableLateCard.byId('result').textContent, 'advertised ok')
})
