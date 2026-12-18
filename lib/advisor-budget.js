import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { digest } from './task-store.js'

export const MANUAL_ADVISOR_MARKER = '@codex'

const advisorError = (code, message) => Object.assign(new Error(message), { code })

// Use the native host's live-agent and open-turn contract. Model arguments
// cannot designate a different turn or grant permission for a manual call.
export function nativeAdvisorScope(agents, agent, dispatchRequestId) {
  const session = agent?.session
  if (!session || typeof agent.id !== 'string' || agent.status !== 'running' ||
      agents?.get?.(agent.id) !== agent || agents?.currentInitiator?.() !== agent ||
      typeof session.eventAt !== 'function' || session.header?.origin === 'subagent') return null
  const start = agents.turnBoundaryOf?.(session)?.openTurnStartSeq
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(session.seq) || start >= session.seq) return null
  const opening = session.eventAt(start)
  if (opening?.type !== 'turn/start' || !Number.isSafeInteger(opening.data?.turn) ||
      !Number.isSafeInteger(session.header?.createdAt)) return null

  let human = null
  for (let seq = session.seq - 1; seq > start; seq--) {
    const event = session.eventAt(seq)
    if (dispatchRequestId && (!event || event.type === 'turn/start' || event.type === 'turn/end')) return null
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      // sessionController.prompt persists its requestId as source.rpcId. A
      // different/extra user message makes a bridge turn ambiguous.
      if (dispatchRequestId && (human || event.data.source.rpcId !== dispatchRequestId)) return null
      human = { seq, content: event.data.content }
      if (!dispatchRequestId) break
    }
  }
  if (!human) return null
  const firstText = Array.isArray(human.content) ? human.content.find(block => block?.type === 'text')?.text : ''
  const directive = !dispatchRequestId && typeof firstText === 'string' &&
    firstText.trimStart().split(/\r?\n/, 1)[0].trimEnd() === MANUAL_ADVISOR_MARKER
  const turnKey = digest([agent.id, session.header.createdAt, opening.data.turn])
  return { turnKey, sessionId: agent.id, turn: opening.data.turn, turnStartSeq: start, manualSeq: directive ? human.seq : null }
}

function writeNew(path, value) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value), 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function readRecord(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

export function codexUsage(value) {
  const names = {
    inputTokens: 'input_tokens', outputTokens: 'output_tokens',
    cachedInputTokens: 'cached_input_tokens', reasoningTokens: 'reasoning_output_tokens',
  }
  return Object.fromEntries(Object.entries(names).map(([key, field]) => {
    const count = value?.[field]
    return [key, Number.isSafeInteger(count) && count >= 0 ? count : null]
  }))
}

/** A page consult has its own receipt. Legacy runner logs mix several callers. */
export function startPageConsultation(directory, kind) {
  const id = digest(randomUUID())
  const consultationId = 'consult-' + id
  const startedAt = Date.now()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeNew(join(directory, id + '.claim.json'), { consultationId, kind, source: 'manual', channel: 'workbench', startedAt })
  return {
    consultationId,
    finish(status, usage) {
      const finishedAt = Date.now()
      writeNew(join(directory, id + '.result.json'), { consultationId, status, finishedAt, elapsedMs: finishedAt - startedAt, usage })
    },
  }
}

export async function readConsultationMetrics(directory, { logRuns = true, signal } = {}) {
  if (!logRuns) return { coverage: 'disabled', records: [] }
  let names
  try {
    names = await readdir(directory)
  } catch (error) {
    return { coverage: error.code === 'ENOENT' ? 'recorded-only' : 'unavailable', records: [] }
  }
  const read = async name => {
    try { return JSON.parse(await readFile(join(directory, name), { encoding: 'utf8', signal })) }
    catch (error) {
      signal?.throwIfAborted()
      if (error.code !== 'ENOENT') coverage = 'partial'
      return null
    }
  }
  let coverage = 'recorded-only'
  const records = []
  const claims = names.filter(name => /^[0-9a-f]{64}\.claim\.json$/.test(name))
  for (let index = 0; index < claims.length; index += 24) {
    signal?.throwIfAborted()
    const batch = await Promise.all(claims.slice(index, index + 24).map(async name => {
      const id = name.slice(0, 64), consultationId = 'consult-' + id
      const claim = await read(name)
      // Claims written only to enforce the budget with logging off have no session ID.
      if (claim?.consultationId !== consultationId || !(claim.sessionId || claim.channel === 'workbench')) return null
      const result = await read(id + '.result.json')
      const match = result?.consultationId === consultationId ? result : null
      return {
        consultationId, source: claim.source, taskId: claim.taskId, runId: claim.runId,
        status: match?.status, usage: match?.usage ?? match?.value?._meta,
      }
    }))
    records.push(...batch.filter(Boolean))
  }
  return { coverage, records }
}

// Reserve before invoking the runner. A lost result or an interrupted write
// leaves a used reservation, so a second process or reload cannot double-send.
export function createAdvisorBudget(directory, { logRuns = true } = {}) {
  return function reserve(scope, { kind, reason, question, input }, taskRun) {
    const source = scope.manualSeq === null ? 'automatic' : 'manual'
    const id = digest([scope.turnKey, scope.manualSeq])
    const consultationId = 'consult-' + id
    const fingerprint = digest([kind, input])
    const claimPath = join(directory, id + '.claim.json')
    const resultPath = join(directory, id + '.result.json')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const startedAt = Date.now()
    const record = { consultationId, source, kind, fingerprint, startedAt }
    if (logRuns) Object.assign(record, { sessionId: scope.sessionId, turn: scope.turn, reason, question }, taskRun)

    try {
      writeNew(claimPath, record)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const claim = readRecord(claimPath)
      const previous = readRecord(resultPath)
      if (claim?.fingerprint === fingerprint && previous?.status === 'completed' && previous.value) {
        return { consultationId, source, replay: previous.value }
      }
      if (!previous) {
        throw advisorError('ADVISOR_IN_PROGRESS_OR_UNKNOWN', '本次咨询已登记，正在执行或结果未确认。保留已有结果并继续可确定的部分。')
      }
      throw advisorError('ADVISOR_BUDGET_USED', '本次专家咨询机会已用完。继续落实已有建议，或请用户发起一次新咨询。')
    }

    return {
      consultationId, source,
      finish(status, value) {
        const result = { consultationId, status, finishedAt: Date.now(), elapsedMs: Date.now() - startedAt }
        if (logRuns && value) result.value = value
        writeNew(resultPath, result)
      },
    }
  }
}
