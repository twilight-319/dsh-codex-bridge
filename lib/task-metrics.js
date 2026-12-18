import { codexUsage } from './advisor-budget.js'
import { projectKey } from './project-key.js'
import { EXECUTION_MODES } from './task-delivery.js'

const PHASES = ['queueMs', 'executionMs', 'humanWaitingMs', 'verificationMs', 'reviewMs', 'totalMs', 'observerMs', 'parallelChildMs']
const DSH_FIELDS = ['modelCalls', 'callsWithUsage', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']
const CODEX_FIELDS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens']
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'REVIEW_REQUIRED'])
const COUNTER = value => Number.isSafeInteger(value) && value >= 0
const IDENTIFIER = value => typeof value === 'string' && value.trim() !== ''
const runKey = (taskId, runId) => JSON.stringify([taskId, runId])

function metric() {
  return { value: null, known: 0, unknown: 0 }
}

function observe(sample, value) {
  if (!COUNTER(value) || !Number.isSafeInteger((sample.value ?? 0) + value)) {
    sample.unknown++
    return
  }
  sample.value = (sample.value ?? 0) + value
  sample.known++
}

function counters(names) {
  return Object.fromEntries(names.map(name => [name, metric()]))
}

function observeCounters(samples, values) {
  for (const [name, sample] of Object.entries(samples)) observe(sample, values?.[name])
}

function originalMode(task) {
  const explicit = task.requestedInput?.executionMode ?? task.executionMode
  if (explicit !== undefined) return EXECUTION_MODES.includes(explicit) ? explicit : null
  const review = task.requestedInput?.review ?? task.review
  if (review === true) return 'reviewed'
  if (task.kind === 'workflow' || IDENTIFIER(task.requestedInput?.plan ?? task.plan)) return 'planned'
  return review === false ? 'direct' : null
}

function runsOf(task, facts) {
  const runs = new Map()
  for (const run of Array.isArray(task.history) ? task.history : []) {
    if (IDENTIFIER(run?.runId)) runs.set(run.runId, run)
  }
  const activeId = IDENTIFIER(task.activeRunId) ? task.activeRunId : task.run?.runId
  if (IDENTIFIER(activeId) && task.run && (!task.run.runId || task.run.runId === activeId)) runs.set(activeId, task.run)
  return [...runs].map(([id, run]) => {
    const key = runKey(task.taskId, id)
    const fact = facts.get(key)
    return { key, run, fact, state: id === activeId ? task.state : fact?.state }
  })
}

function acceptance({ run, state, fact }, mode) {
  if (state === 'CANCELLED' || run.outcome === 'cancelled' || run.result?.stopReason === 'cancelled') return 'cancelled'
  const human = fact?.firstHumanDecision ?? run.humanReview?.decision
  if (human === 'accept') return 'passed'
  if (human === 'changes_requested' || run.verification?.status === 'failed') return 'failed'
  if (mode === 'reviewed' && ['revise', 'reject'].includes(run.review?.verdict)) return 'failed'
  if (state !== 'FAILED' && run.verification?.status === 'passed' && (mode !== 'reviewed' || run.review?.verdict === 'approve')) return 'passed'
  if (state === 'REVIEW_REQUIRED' || run.result?.stopReason === 'completed' || run.outcome === 'completed') return 'unverified'
  if (state && !TERMINAL.has(state)) return 'pending'
  return 'missing'
}

function firstRun(records) {
  const first = records.filter(({ run }) => run.attempt === 1)
  return first.length === 1 ? first[0] : null
}

function failedRound(record, mode) {
  if (record.state === 'FAILED') return 1
  const assessment = acceptance(record, mode)
  if (assessment === 'failed') return 1
  if (assessment === 'cancelled' || assessment === 'passed' || record.state === 'SUCCEEDED') return 0
  if (!record.state && ['error', 'timeout', 'budget-exhausted', 'question-expired', 'aborted'].includes(record.run.outcome)) return 1
  return null
}

function ordinaryRepairs(records) {
  const attempts = new Set(records.map(({ run }) => run.attempt))
  if (records.length === 0 || attempts.size !== records.length) return null
  for (let attempt = 1; attempt <= records.length; attempt++) if (!attempts.has(attempt)) return null
  return records.length - 1
}

function consultSource() {
  return { count: null, completed: null, failed: null, unknown: null, usage: counters(CODEX_FIELDS) }
}

function consultations() {
  return { manual: consultSource(), automatic: consultSource(), unknown: consultSource() }
}

function addConsultation(target, record) {
  const source = record.source === 'manual' || record.source === 'automatic' ? record.source : 'unknown'
  const summary = target[source]
  summary.count = (summary.count ?? 0) + 1
  const status = record.status === 'completed' || record.status === 'failed' ? record.status : 'unknown'
  for (const key of ['completed', 'failed', 'unknown']) summary[key] = (summary[key] ?? 0) + Number(key === status)
  observeCounters(summary.usage, record.usage)
}

function createGroup(key, cwd, mode) {
  return {
    projectKey: key, cwd, executionMode: mode, taskCount: 0,
    firstPass: { passed: 0, assessed: 0, unknown: 0, unknownRepairs: 0, rate: null, excluded: { pending: 0, cancelled: 0, unverified: 0, missing: 0 } },
    finalFailures: metric(), failureRounds: metric(), repairRounds: metric(),
    timing: counters(PHASES),
    usage: { dsh: counters(DSH_FIELDS), codex: { taskReview: counters(CODEX_FIELDS), external: null } },
    consultations: consultations(),
  }
}

function observeRootTiming(group, { run, fact }, mode) {
  for (const phase of PHASES) {
    if (phase === 'parallelChildMs') continue
    let value = run.timing?.[phase]
    if (phase === 'observerMs') value = run.coordination?.observerMs
    if (phase === 'humanWaitingMs') value = fact?.waitingIncomplete ? null : fact?.waitingMs ?? value
    if (phase === 'reviewMs') {
      if (value === 0 && mode === 'reviewed' && !run.review) value = null
      value ??= run.review?.elapsedMs
    }
    observe(group.timing[phase], value)
  }
}

function observeDsh(group, record) {
  const usage = record?.run.usage
  // The empty record-window placeholder is not evidence of zero calls.
  const values = usage?.status === 'unknown'
    ? { modelCalls: usage.modelCalls > 0 ? usage.modelCalls : null }
    : usage
  observeCounters(group.usage.dsh, values)
}

/** All observations are sums over identified samples. Coverage is per field. */
export function summarizeTaskMetrics(
  { tasks, runFacts = new Map(), workflowFailures = new Map(), firstWorkflowFailures = new Set() },
  { coverage = 'unavailable', records = [] } = {},
) {
  const byId = new Map()
  for (const task of tasks) if (IDENTIFIER(task.taskId)) byId.set(task.taskId, task)
  const children = new Map(), groups = new Map(), groupForRun = new Map(), projectKeys = new Map()
  const unattributed = {
    tasks: { missingProject: 0, missingMode: 0, legacy: 0 },
    consultationCoverage: coverage,
    consultations: consultations(),
  }
  for (const task of byId.values()) {
    if (!IDENTIFIER(task.parentTaskId)) continue
    if (!children.has(task.parentTaskId)) children.set(task.parentTaskId, [])
    children.get(task.parentTaskId).push(task)
  }

  for (const task of byId.values()) {
    if (IDENTIFIER(task.parentTaskId)) continue
    if (task.legacy || task.state === 'LEGACY') { unattributed.tasks.legacy++; continue }
    if (!IDENTIFIER(task.cwd)) { unattributed.tasks.missingProject++; continue }
    const mode = originalMode(task)
    if (!mode) { unattributed.tasks.missingMode++; continue }
    if (!projectKeys.has(task.cwd)) projectKeys.set(task.cwd, projectKey(task.cwd))
    const key = projectKeys.get(task.cwd), groupKey = JSON.stringify([key, mode])
    if (!groups.has(groupKey)) groups.set(groupKey, createGroup(key, task.cwd, mode))
    const group = groups.get(groupKey)
    group.taskCount++
    observe(group.finalFailures, TERMINAL.has(task.state) && task.state !== 'REVIEW_REQUIRED' ? Number(task.state === 'FAILED') : null)

    const rootRuns = runsOf(task, runFacts)
    const first = firstRun(rootRuns)
    const workflow = task.kind === 'workflow'
    const repairs = workflow ? task.workflow?.repairsUsed : ordinaryRepairs(rootRuns)
    observe(group.repairRounds, repairs)
    let firstOutcome = first ? acceptance(first, mode) : 'missing'
    const failures = new Set(workflow ? workflowFailures.get(task.taskId) : [])
    const childTasks = workflow ? children.get(task.taskId) ?? [] : []
    const childRuns = childTasks.flatMap(child => runsOf(child, runFacts).map(record => ({ ...record, mode: originalMode(child) })))
    if (workflow && firstOutcome !== 'cancelled') {
      if (firstWorkflowFailures.has(task.taskId)) firstOutcome = 'failed'
      else if (repairs > 0) {
        firstOutcome = childRuns.some(record => record.run.attempt === 1 && acceptance(record, record.mode) === 'failed') ? 'failed' : 'missing'
      }
    }
    if (firstOutcome === 'passed' || firstOutcome === 'failed') {
      group.firstPass.assessed++
      if (firstOutcome === 'passed' && repairs === 0) group.firstPass.passed++
      if (firstOutcome === 'passed' && !COUNTER(repairs)) group.firstPass.unknownRepairs++
    } else {
      group.firstPass.unknown++
      group.firstPass.excluded[firstOutcome]++
    }

    for (const record of rootRuns) {
      groupForRun.set(record.key, group)
      observe(group.failureRounds, failedRound(record, mode))
      observeRootTiming(group, record, mode)
      if (!workflow || childTasks.length === 0) observeDsh(group, record)
      if (mode === 'reviewed' || record.run.review || record.run.reviewIntent) {
        observeCounters(group.usage.codex.taskReview, codexUsage(record.run.review?.usage))
      }
    }
    if (rootRuns.length === 0) {
      observe(group.failureRounds, null)
      for (const phase of PHASES) if (phase !== 'parallelChildMs') observe(group.timing[phase], null)
      if (childTasks.length === 0) observeDsh(group)
      if (mode === 'reviewed') observeCounters(group.usage.codex.taskReview, null)
    }
    for (const record of childRuns) {
      groupForRun.set(record.key, group)
      observe(group.failureRounds, failures.delete(record.key) ? 1 : failedRound(record, record.mode))
      observe(group.timing.parallelChildMs, record.run.timing?.totalMs)
      observeDsh(group, record)
    }
    if (failures.size) {
      group.failureRounds.value = (group.failureRounds.value ?? 0) + failures.size
      group.failureRounds.known += failures.size
    }
    const foundChildren = new Set(childTasks.map(child => child.taskId))
    const childRunKeys = new Set(childRuns.map(record => record.key))
    const missingRuns = childTasks
      .map(child => runKey(child.taskId, child.activeRunId ?? child.run?.runId))
      .filter(key => !childRunKeys.has(key))
    const nodes = task.workflow?.nodes
    const missingChildren = Array.isArray(nodes)
      ? nodes.filter(node => node?.childTaskId && !foundChildren.has(node.childTaskId)).map(node => runKey(node.childTaskId, node.childRunId))
      : []
    for (const key of [...missingRuns, ...missingChildren]) {
      if (!failures.has(key)) observe(group.failureRounds, null)
      observe(group.timing.parallelChildMs, null)
      observeDsh(group)
    }
  }

  const seen = new Set()
  for (const record of records) {
    if (!IDENTIFIER(record.consultationId) || seen.has(record.consultationId)) continue
    seen.add(record.consultationId)
    const group = IDENTIFIER(record.taskId) && IDENTIFIER(record.runId) && groupForRun.get(runKey(record.taskId, record.runId))
    addConsultation(group ? group.consultations : unattributed.consultations, record)
  }
  for (const group of groups.values()) {
    const first = group.firstPass
    if (first.assessed && first.unknownRepairs === 0) first.rate = first.passed / first.assessed
  }
  return { schemaVersion: 1, groups: [...groups.values()], unattributed }
}
