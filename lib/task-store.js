/** Single-writer, fsynced, hash-chained journal. Snapshots are derived caches only. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex')
export const taskError = (message, code = 'invalid-task', status = 400) => Object.assign(new Error(message), { code, status })
function taskProjection() {
  const tasks = new Map()
  const runFacts = new Map()
  const workflowFailures = new Map()
  const firstWorkflowFailures = new Set()
  function recordRunFacts({ task, at }) {
    const { taskId, activeRunId, state } = task
    if (!activeRunId) return
    const key = JSON.stringify([taskId, activeRunId])
    const fact = runFacts.get(key) ?? { waitingMs: null, waitingSince: null }
    const waiting = state === 'WAITING_INPUT' || state === 'WAITING_APPROVAL'
    if (waiting && fact.waitingSince === null) fact.waitingSince = at
    if (!waiting && fact.waitingSince !== null) {
      if (state !== 'RECONCILING' && at >= fact.waitingSince) {
        fact.waitingMs = (fact.waitingMs ?? 0) + at - fact.waitingSince
      } else fact.waitingIncomplete = true
      fact.waitingSince = null
    }
    fact.state = state
    if (['accept', 'changes_requested'].includes(task.run?.humanReview?.decision)) {
      fact.firstHumanDecision ??= task.run.humanReview.decision
    }
    runFacts.set(key, fact)
  }
  function recordWorkflowFailures(task) {
    const { taskId, workflow } = task
    const previous = tasks.get(taskId)
    const oldNodes = previous?.workflow?.nodes
    const previouslyFailed = new Set(Array.isArray(oldNodes) ? oldNodes.filter(node => node?.state === 'FAILED').map(node => node.id) : [])
    const failures = workflowFailures.get(taskId) ?? new Set()
    const nodes = workflow?.nodes
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (node?.state !== 'FAILED' || previouslyFailed.has(node.id)) continue
      // Root verification can later describe a repaired delivery.
      if (workflow.repairsUsed === 0) firstWorkflowFailures.add(taskId)
      const childRunId = tasks.get(node.childTaskId)?.activeRunId ?? node.childRunId
      if (node.childTaskId && childRunId) failures.add(JSON.stringify([node.childTaskId, childRunId]))
      else {
        const repairs = Object.values(workflow.repairKeys ?? {}).filter(intent => intent?.nodeId === node.id).length
        failures.add(JSON.stringify([taskId, node.id, repairs]))
      }
    }
    workflowFailures.set(taskId, failures)
  }
  return {
    tasks,
    apply(body) {
      recordRunFacts(body)
      if (body.type === 'workflow.child_failed') recordWorkflowFailures(body.task)
      tasks.set(body.task.taskId, body.task)
    },
    snapshot: () => structuredClone({ tasks: [...tasks.values()], runFacts, workflowFailures, firstWorkflowFailures }),
  }
}

function replayJournal(directory, journal, apply, repairTail = false) {
  let seq = 0, hash = ''
  const segments = fs.readdirSync(directory).filter(name => /^segment-[0-9]+\.jsonl$/.test(name)).sort()
  for (const source of [...segments.map(name => path.join(directory, name)), journal]) {
    let bytes
    try { bytes = fs.readFileSync(source) }
    catch (error) {
      if (source === journal && error.code === 'ENOENT') continue
      throw error
    }
    const end = bytes.lastIndexOf(10) + 1
    if (end < bytes.length) {
      if (source !== journal) throw new Error('incomplete sealed segment')
      if (repairTail) {
        fs.writeFileSync(path.join(directory, `incomplete-${randomUUID()}.bin`), bytes.subarray(end), { mode: 0o600 })
        fs.truncateSync(source, end)
      }
      bytes = bytes.subarray(0, end)
    }
    for (const line of bytes.toString('utf8').split('\n').filter(Boolean)) {
      const { checksum, ...body } = JSON.parse(line)
      if (body.v !== 1 || body.seq !== seq + 1 || body.prev !== hash || digest(body) !== checksum) throw new Error('journal integrity failure')
      seq = body.seq
      hash = checksum
      apply(body, checksum)
    }
  }
  return { seq, hash }
}

export function readTaskMetricsSnapshot(directory) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const projection = taskProjection()
    let beforeSegments = null
    try {
      beforeSegments = fs.readdirSync(directory).filter(name => /^segment-[0-9]+\.jsonl$/.test(name)).sort()
      replayJournal(directory, path.join(directory, 'events.jsonl'), projection.apply)
      const afterSegments = fs.readdirSync(directory).filter(name => /^segment-[0-9]+\.jsonl$/.test(name)).sort()
      if (beforeSegments.length !== afterSegments.length || beforeSegments.some((name, i) => name !== afterSegments[i])) {
        if (attempt < 2) continue
      }
      return projection.snapshot()
    } catch (error) {
      if (error.code === 'ENOENT' && error.syscall === 'scandir') return projection.snapshot()
      if (attempt < 2 && (error.code === 'ENOENT' || /journal integrity failure/.test(error.message))) continue
      throw taskError('无法读取任务日志，请诊断后重试。', 'task-store-unreadable', 503)
    }
  }
  throw taskError('无法读取任务日志，请诊断后重试。', 'task-store-unreadable', 503)
}

export function createTaskStore(directory, { segmentBytes = 4 * 1024 * 1024 } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const lock = path.join(directory, 'writer.lock'), journal = path.join(directory, 'events.jsonl')
  const owner = randomUUID()
  let lockFd
  try { lockFd = fs.openSync(lock, 'wx', 0o600) } catch { throw taskError('任务库已被占用；确认原宿主停止后再处理 writer.lock。', 'task-store-locked', 503) }
  fs.writeFileSync(lockFd, JSON.stringify({ owner, pid: process.pid, createdAt: Date.now() })); fs.fsyncSync(lockFd)
  let fd, closed = false, poisoned = false, seq, hash
  const events = []
  const projection = taskProjection()
  const { tasks } = projection
  function acceptEvent(body, checksum) {
    events.push({ seq: body.seq, type: body.type, at: body.at, taskId: body.task.taskId, runId: body.task.activeRunId, eventId: checksum })
    projection.apply(body)
  }
  try {
    const replay = replayJournal(directory, journal, acceptEvent, true)
    seq = replay.seq
    hash = replay.hash
    fd = fs.openSync(journal, 'a', 0o600)
  } catch (error) {
    fs.closeSync(lockFd); fs.unlinkSync(lock)
    throw taskError('任务日志损坏，已停止写入；请保留原文件并诊断。', 'task-store-corrupt', 503)
  }
  return {
    get: id => structuredClone(tasks.get(id)),
    list: predicate => {
      const out = []
      for (const task of tasks.values()) {
        if (!predicate || predicate(task)) out.push(structuredClone(task))
      }
      return out
    },
    find: predicate => {
      for (const task of tasks.values()) {
        if (predicate(task)) return structuredClone(task)
      }
      return undefined
    },
    some: predicate => {
      for (const task of tasks.values()) {
        if (predicate(task)) return true
      }
      return false
    },
    events: (id, after = 0) => events.filter(e => e.seq > after && e.taskId === id).map(e => ({ ...e })),
    metricsSnapshot: projection.snapshot,
    commit(task, type) {
      if (closed || poisoned) throw taskError('任务库不可写。', 'task-store-unavailable', 503)
      const body = { v: 1, seq: seq + 1, prev: hash, at: Date.now(), type, task: structuredClone(task) }
      const record = { ...body, checksum: digest(body) }, buffer = Buffer.from(JSON.stringify(record) + '\n')
      try {
        let written = 0
        while (written < buffer.length) written += fs.writeSync(fd, buffer, written, buffer.length - written)
        fs.fsyncSync(fd)
        if(fs.fstatSync(fd).size>=segmentBytes) {
          fs.closeSync(fd)
          fs.renameSync(journal,path.join(directory,`segment-${String(body.seq).padStart(16,'0')}.jsonl`))
          fd=fs.openSync(journal,'a',0o600)
        }
      } catch (error) { poisoned = true; throw taskError('任务记录写入失败，已停止派发。', 'task-store-write-failed', 503) }
      seq = body.seq; hash = record.checksum; acceptEvent(body, record.checksum)
      return structuredClone(body.task)
    },
    checkpoint() {
      const temp = path.join(directory, `snapshot-${owner}.tmp`)
      const out = fs.openSync(temp, 'w', 0o600)
      try { fs.writeFileSync(out, JSON.stringify({ v: 1, seq, hash, tasks: [...tasks.values()] })); fs.fsyncSync(out) } finally { fs.closeSync(out) }
      fs.renameSync(temp, path.join(directory, 'snapshot.json'))
    },
    close() {
      if (closed) return
      closed = true; fs.closeSync(fd); fs.closeSync(lockFd)
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).owner === owner) fs.unlinkSync(lock)
    },
  }
}
