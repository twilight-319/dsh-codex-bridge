// Offline release gate. No real profile mutations, model calls or live tasks.
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'

const root = new URL('..', import.meta.url)
const args = process.argv.slice(2)
const serial = args.includes('--serial')
const jobsArg = args.includes('--jobs') ? Number(args[args.indexOf('--jobs') + 1]) : NaN
const defaultJobs = Math.min(4, Math.max(1, typeof availableParallelism === 'function' ? availableParallelism() : 4))
const concurrency = serial ? 1 : (Number.isInteger(jobsArg) && jobsArg > 0 ? jobsArg : defaultJobs)

function runNode(nodeArgs, { timeoutMs = 60000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, nodeArgs, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = '', timedOut = false
    child.stdout.on('data', chunk => { output += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { output += chunk.toString('utf8') })
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, timeoutMs)
    timer.unref?.()
    child.on('error', err => { clearTimeout(timer); resolve({ status: 1, output: output + String(err) }) })
    child.on('close', code => {
      clearTimeout(timer)
      const status = timedOut ? 124 : (code ?? 1)
      if (timedOut) output += `\nTimed out after ${timeoutMs}ms\n`
      resolve({ status, output })
    })
  })
}

async function runPool(items, limit, worker) {
  let index = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]
      await worker(current)
    }
  })
  await Promise.all(runners)
}

const startedAt = Date.now()
const checks = [
  'index.js',
  'client.js',
  ...readdirSync(new URL('../lib', import.meta.url)).filter(n => n.endsWith('.js')).map(n => 'lib/' + n),
  ...readdirSync(new URL('../bin', import.meta.url)).filter(n => n.endsWith('.mjs')).map(n => 'bin/' + n),
  'tools/release-check.mjs',
  'tools/test-browser-workbench.mjs',
  'tools/test-task-card.mjs',
]

const syntaxFailures = []
await runPool(checks, Math.max(concurrency, 8), async file => {
  const result = await runNode(['--check', file], { timeoutMs: 30000 })
  if (result.status !== 0) syntaxFailures.push({ file, ...result })
})
if (syntaxFailures.length > 0) {
  for (const failure of syntaxFailures) {
    process.stderr.write(`\n=== syntax check failed: ${failure.file} ===\n${failure.output}`)
  }
  process.exit(syntaxFailures[0].status || 1)
}

// Schedule the slowest suite first so shorter suites run alongside it.
const tests = [
  'test-workflow-scheduler',
  'test-task-core',
  'test-endpoint-mcp',
  'test-codex-plugin',
  'test-efficient-delivery',
  'test-task-card',
  'test-task-observer',
  'test-merge-compat',
  'test-task-workbench',
  'test-task-metrics',
  'test-advisor-delivery',
  'test-release-operations',
  'test-frozen-executor',
  'test-task-tuning',
  'test-async-adapter-budget',
  'test-long-tasks',
  'test-retest-regressions',
  'test-acceptance-regressions',
  'test-auth-classify',
  'test-endpoint-discovery',
  'test-publish-origin',
  'test-publish-origin-invalid',
  'test-execution-policy',
  'test-http-route-modes',
  'test-question-relay',
  'test-session-executor',
  'test-native-client',
  'test-model-settings-client',
]

const failures = []
await runPool(tests, concurrency, async test => {
  const result = await runNode(['tools/' + test + '.mjs'], { timeoutMs: 60000 })
  process.stdout.write('\n=== ' + test + ' ===\n' + result.output)
  if (result.status !== 0) failures.push({ test, status: result.status })
})

if (failures.length > 0) {
  console.error('\nFAIL: ' + failures.map(f => `${f.test} (exit ${f.status})`).join(', '))
  process.exit(failures[0].status || 1)
}

const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\nPASS: syntax checks and all ${tests.length} offline regression suites (${elapsedSec}s, jobs=${concurrency}).`)
