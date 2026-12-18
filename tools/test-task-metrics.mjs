import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectKey } from '../lib/project-key.js'
import { createTaskBrowserApi } from '../lib/task-browser-api.js'
import { summarizeTaskMetrics } from '../lib/task-metrics.js'
import { createTaskStore, readTaskMetricsSnapshot } from '../lib/task-store.js'

const run = (runId, attempt, fields = {}) => ({ runId, attempt, ...fields })
const task = (taskId, cwd, executionMode, state, current, fields = {}) => ({
  taskId, cwd, executionMode, state, activeRunId: current?.runId, run: current, history: [], ...fields,
})
const usage = (inputTokens, totalMs) => ({
  usage: { status: 'observed', modelCalls: 1, inputTokens, outputTokens: 0 },
  timing: { executionMs: totalMs - 1, totalMs },
})
const sum = (value, known, unknown) => ({ value, known, unknown })

test('root modes, first acceptance, deduplication and field coverage survive journal replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-task-metrics-'))
  const directory = join(root, 'journal')
  const store = createTaskStore(directory, { segmentBytes: 1200 })
  const now = Date.now
  let clock = now()
  const commit = (row, type = 'run.finished') => store.commit(row, type)
  try {
    Date.now = () => clock
    const old = run('shared-run-id', 1, { ...usage(3, 20), verification: { status: 'failed' } })
    const child = task('child', join(root, 'workspace'), 'direct', 'FAILED', old, { parentTaskId: 'flow', workflowNodeId: 'alpha' })
    const workflow = task('flow', root, 'planned', 'WORKFLOW_PAUSED', run('parent', 1, { ...usage(999, 54), timing: { totalMs: 54 } }), {
      kind: 'workflow',
      workflow: { repairsUsed: 0, nodes: [{ id: 'alpha', childTaskId: child.taskId, state: 'ADMITTED' }] },
    })
    commit(child)
    commit(workflow, 'workflow.child_admitted')
    workflow.workflow.nodes[0].state = 'FAILED'
    commit(workflow, 'workflow.child_failed')
    commit(workflow, 'workflow.child_failed')
    workflow.state = 'WAITING_APPROVAL'
    commit(workflow, 'workflow.attention_changed')
    clock += 12
    commit(workflow, 'workflow.child_state')
    clock += 13
    workflow.state = 'RUNNING'
    commit(workflow, 'workflow.attention_changed')
    const newChild = run('new-worker', 2, { ...usage(8, 24), verification: { status: 'passed' } })
    commit(task('child', child.cwd, 'direct', 'SUCCEEDED', newChild, {
      parentTaskId: workflow.taskId, history: [{ ...old, ...usage(500, 22) }, old, { ...newChild, ...usage(500, 26) }],
    }))
    workflow.workflow.nodes[0].state = 'COMPLETED'
    workflow.workflow.repairsUsed = 1
    workflow.state = 'SUCCEEDED'
    workflow.run.verification = { status: 'passed' }
    commit(workflow, 'workflow.finished')

    const accepted = task('accepted', root, 'direct', 'SUCCEEDED', run('shared-run-id', 1, {
      humanReview: { decision: 'accept' }, timing: { queueMs: 0 },
    }))
    commit(accepted)
    const rejectedThenAccepted = task('human-override', root, 'direct', 'REVIEW_REQUIRED', run('human-override', 1, {
      humanReview: { decision: 'changes_requested' },
    }))
    commit(rejectedThenAccepted, 'review.recorded')
    rejectedThenAccepted.state = 'SUCCEEDED'
    rejectedThenAccepted.run.humanReview.decision = 'accept'
    commit(rejectedThenAccepted, 'review.recorded')
    commit(task('dispatch-failure', root, 'direct', 'FAILED', run('dispatch-failure', 1, { error: { code: 'pre-dispatch' } })))
    commit(task('cancelled', root, 'direct', 'CANCELLED', run('cancelled', 1)))
    commit(task('unverified', root, 'direct', 'REVIEW_REQUIRED', run('unverified', 1, { verification: { status: 'not_configured' } })))
    commit(task('active', root, 'direct', 'RUNNING', run('active', 1)))
    commit(task('unattributed-legacy', root, undefined, 'LEGACY', null, { legacy: true }))
    const rejected = run('review-1', 1, {
      verification: { status: 'passed' }, review: { verdict: 'revise', usage: { input_tokens: 12, output_tokens: 0 } },
    })
    commit(task('reviewed', root, 'reviewed', 'REVIEW_REQUIRED', rejected))
    commit(task('reviewed', root, 'direct', 'SUCCEEDED', run('review-2', 2, {
      verification: { status: 'passed' }, review: { verdict: 'approve', usage: { input_tokens: 5, cached_input_tokens: 0 } },
    }), { requestedInput: { executionMode: 'reviewed' }, history: [rejected, rejected] }))
    const consultations = {
      coverage: 'recorded-only',
      records: [
        { consultationId: 'same-consult', source: 'automatic', taskId: 'child', runId: 'shared-run-id', status: 'completed', usage: { inputTokens: 7 } },
        { consultationId: 'same-consult', source: 'automatic', taskId: 'child', runId: 'shared-run-id', status: 'completed', usage: { inputTokens: 7 } },
        { consultationId: 'stale-key', source: 'manual', taskId: 'accepted', runId: 'new-worker', status: 'failed' },
        { consultationId: 'manual-without-key', source: 'manual', status: 'completed', usage: { outputTokens: 0 } },
        { consultationId: 'missing-result', source: 'automatic' },
      ],
    }
    const before = (await readdir(directory)).sort()
    assert.ok(before.some(name => name.startsWith('segment-')), 'exercise sealed history')
    const journal = join(directory, 'events.jsonl')
    await appendFile(journal, '{"incomplete":')
    const incomplete = await readFile(journal, 'utf8')
    const report = summarizeTaskMetrics(readTaskMetricsSnapshot(directory), consultations)
    assert.deepEqual(report, summarizeTaskMetrics(store.metricsSnapshot(), consultations))
    assert.equal(await readFile(journal, 'utf8'), incomplete, 'metrics must not repair a partial journal')
    assert.deepEqual((await readdir(directory)).sort(), before, 'metrics must not create locks or backups')
    const planned = report.groups.find(group => group.executionMode === 'planned')
    const direct = report.groups.find(group => group.executionMode === 'direct')
    const reviewed = report.groups.find(group => group.executionMode === 'reviewed')
    assert.equal(planned.projectKey, projectKey(root))
    assert.equal(planned.taskCount, 1, 'workers are excluded from project task count')
    assert.deepEqual(planned.failureRounds, sum(1, 3, 0), 'a worker failure and its parent event are one round')
    assert.deepEqual(planned.repairRounds, sum(1, 1, 0))
    assert.deepEqual(planned.timing.humanWaitingMs, sum(25, 1, 0), 'repeated approval snapshots are one interval')
    assert.deepEqual(planned.timing.parallelChildMs, sum(44, 2, 0))
    assert.deepEqual(planned.timing.totalMs, sum(54, 1, 0))
    assert.deepEqual(planned.usage.dsh.inputTokens, sum(11, 2, 0))
    assert.deepEqual(planned.usage.dsh.outputTokens, sum(0, 2, 0))
    assert.deepEqual(planned.usage.dsh.cacheReadTokens, sum(null, 0, 2))
    assert.equal(planned.firstPass.rate, 0)
    assert.equal(planned.consultations.automatic.count, 1)
    assert.deepEqual(planned.consultations.automatic.usage.inputTokens, sum(7, 1, 0))
    assert.equal(direct.taskCount, 6)
    assert.deepEqual(direct.firstPass, {
      passed: 1, assessed: 2, unknown: 4, unknownRepairs: 0, rate: 0.5,
      excluded: { pending: 1, cancelled: 1, unverified: 1, missing: 1 },
    })
    assert.deepEqual(direct.finalFailures, sum(1, 4, 2))
    assert.deepEqual(direct.timing.queueMs, sum(0, 1, 5))
    assert.deepEqual(reviewed.repairRounds, sum(1, 1, 0))
    assert.equal(reviewed.firstPass.rate, 0)
    assert.deepEqual(reviewed.usage.codex.taskReview.inputTokens, sum(17, 2, 0))
    assert.deepEqual(reviewed.usage.codex.taskReview.outputTokens, sum(0, 1, 1))
    assert.equal(reviewed.usage.codex.external, null)
    assert.equal(report.unattributed.tasks.legacy, 1)
    assert.equal(report.unattributed.consultations.manual.count, 2)
    assert.equal(report.unattributed.consultations.automatic.unknown, 1)
  } finally {
    Date.now = now
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('first workflow node failure is assessed after repair without counting it twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-task-first-failure-'))
  const directory = join(root, 'journal')
  const store = createTaskStore(directory)
  const passed = { verification: { status: 'passed' } }
  const node = (childTaskId, childRunId) => ({ id: 'build', childTaskId, childRunId, state: 'ADMITTED' })
  const workflow = (id, cwd, entry) => task(id, cwd, 'planned', 'RUNNING', run(id, 1), {
    kind: 'workflow',
    workflow: { repairsUsed: 0, nodes: [entry] },
  })
  function recordFailure(flow) {
    store.commit(flow, 'workflow.child_admitted')
    flow.workflow.nodes[0].state = 'FAILED'
    store.commit(flow, 'workflow.child_failed')
    store.commit(flow, 'workflow.child_failed')
  }
  function finish(flow, repairsUsed) {
    flow.workflow.repairsUsed = repairsUsed
    flow.workflow.nodes[0].state = 'COMPLETED'
    flow.state = 'SUCCEEDED'
    Object.assign(flow.run, passed)
    store.commit(flow, 'workflow.finished')
  }
  try {
    const repaired = workflow('capture-failed', root, node('worker', 'first'))
    const first = run('first', 1, passed)
    const worker = task('worker', root, 'direct', 'SUCCEEDED', first, {
      parentTaskId: repaired.taskId, workflowNodeId: 'build',
    })
    store.commit(worker, 'run.finished')
    recordFailure(repaired)
    repaired.workflow.nodes[0].state = 'REPAIRING'
    repaired.workflow.repairsUsed = 1
    store.commit(repaired, 'workflow.repair_intent')
    store.commit({ ...worker, activeRunId: 'second', run: run('second', 2, passed), history: [first] }, 'run.finished')
    repaired.workflow.nodes[0].childRunId = 'second'
    finish(repaired, 1)
    finish(workflow('first-pass', root, { id: 'build' }), 0)
    finish(workflow('historical-without-evidence', root, { id: 'build' }), 1)

    const noRun = workflow('dispatch-failed', join(root, 'dispatch'), { id: 'build', state: 'SUBMITTING' })
    recordFailure(noRun)
    finish(noRun, 1)
    const missingChild = workflow('missing-child', join(root, 'missing-child'), node('missing-worker', 'missing-run'))
    recordFailure(missingChild)
    const laterFailure = workflow('repair-already-in-progress', join(root, 'later'), { id: 'build' })
    laterFailure.workflow.repairsUsed = 1
    recordFailure(laterFailure)
    finish(laterFailure, 2)

    store.close()
    const { groups } = summarizeTaskMetrics(readTaskMetricsSnapshot(directory))
    const groupAt = cwd => groups.find(group => group.cwd === cwd)
    const planned = groupAt(root)
    assert.deepEqual(planned.firstPass, {
      passed: 1, assessed: 2, unknown: 1, unknownRepairs: 0, rate: 0.5,
      excluded: { pending: 0, cancelled: 0, unverified: 0, missing: 1 },
    })
    assert.deepEqual(planned.failureRounds, sum(1, 5, 0))
    assert.deepEqual(planned.repairRounds, sum(2, 3, 0))
    assert.equal(groupAt(noRun.cwd).firstPass.assessed, 1)
    assert.deepEqual(groupAt(noRun.cwd).failureRounds, sum(1, 2, 0))
    assert.deepEqual(groupAt(noRun.cwd).repairRounds, sum(1, 1, 0))
    assert.equal(groupAt(missingChild.cwd).firstPass.assessed, 1)
    assert.deepEqual(groupAt(missingChild.cwd).failureRounds, sum(1, 1, 1))
    assert.equal(groupAt(laterFailure.cwd).firstPass.excluded.missing, 1)
    assert.deepEqual(groupAt(laterFailure.cwd).failureRounds, sum(1, 2, 0))
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('metrics is a read-only same-origin action and a missing store stays missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-task-metrics-empty-'))
  try {
    let reads = 0
    const handler = createTaskBrowserApi({
      manager() { assert.fail('metrics called the task manager') },
      metrics({ signal }) {
        assert.equal(signal.aborted, false)
        reads++
        return summarizeTaskMetrics(readTaskMetricsSnapshot(join(root, 'missing')), { coverage: 'disabled' })
      },
    })
    const url = 'http://localhost/api/dsh-codex-bridge.v2.task-workbench'
    const request = origin => new Request(url, { method: 'POST', headers: { origin }, body: '{"action":"metrics"}' })
    assert.equal((await handler(request('https://example.com'))).status, 403)
    assert.equal((await handler(new Request(url))).status, 405)
    const response = await handler(request('http://localhost'))
    assert.equal(reads, 1)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const { ok, value } = await response.json()
    assert.equal(ok, true)
    assert.equal(value.schemaVersion, 1)
    assert.deepEqual(value.groups, [])
    assert.equal(value.unattributed.consultationCoverage, 'disabled')
    assert.equal(value.unattributed.consultations.manual.count, null)
    assert.deepEqual(await readdir(root), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
