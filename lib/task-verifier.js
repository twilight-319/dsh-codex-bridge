import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpath, readFile, stat } from 'node:fs/promises'
import { resolve, relative, isAbsolute } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { digest } from './task-store.js'
function runGitStream(args, { maxChars, hashStdout = false, timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const hasher = hashStdout ? createHash('sha256') : null
    const decoder = new StringDecoder('utf8')
    let text = '', truncated = false, settled = false, timedOut = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) rejectPromise(err)
      else resolvePromise(value)
    }
    const onAbort = () => { try { child.kill() } catch {} }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => { timedOut = true; try { child.kill() } catch {} }, timeoutMs)
    timer.unref?.()
    child.stdout.on('data', chunk => {
      if (hasher) hasher.update(chunk)
      if (!truncated) {
        text += decoder.write(chunk)
        if (text.length > maxChars) {
          text = text.slice(0, maxChars)
          truncated = true
        }
      }
    })
    child.on('error', err => finish(signal?.aborted ? (signal.reason ?? new DOMException('Aborted', 'AbortError')) : err))
    child.on('close', code => {
      if (!truncated) {
        const rest = decoder.end()
        if (rest) {
          text += rest
          if (text.length > maxChars) {
            text = text.slice(0, maxChars)
            truncated = true
          }
        }
      }
      if (signal?.aborted) return finish(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      if (timedOut) return finish(new Error('git command timed out'))
      if (code !== 0) return finish(new Error(`git exited with code ${code}`))
      finish(null, { text, hash: hasher ? hasher.digest('hex') : null, truncated })
    })
  })
}
export async function workspaceEvidence(cwd, { signal } = {}) {
  // Wait for both Git processes to exit, including when one fails outside a repository.
  const [status, diff] = await Promise.allSettled([
    runGitStream(['-C', cwd, 'status', '--porcelain=v1'], { maxChars: 30000, timeoutMs: 15000, signal }),
    runGitStream(['-C', cwd, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD'], { maxChars: 100000, hashStdout: true, timeoutMs: 15000, signal }),
  ])
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  if (status.status === 'rejected' || diff.status === 'rejected') return { available: false, at: Date.now() }
  return { available: true, status: status.value.text, diff: diff.value.text, diffHash: diff.value.hash, at: Date.now() }
}
export async function verifyTask({ cwd, profile, service, signal }) {
  if (!profile) return { status: 'not_configured', checks: [], artifacts: [] }
  const checks = [], artifacts = []
  const root = await realpath(cwd)
  for (const entry of profile.files ?? []) {
    signal?.throwIfAborted()
    try {
      const target = await realpath(resolve(root, entry.path)), rel = relative(root, target)
      if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) throw new Error('outside workspace')
      const info = await stat(target)
      if (!info.isFile() || info.size > 10 * 1024 * 1024) throw new Error('not a bounded file')
      const hash = digest(await readFile(target))
      artifacts.push({ path: rel, bytes: info.size, hash })
      checks.push({ kind: 'file', path: rel, passed: entry.sha256 ? entry.sha256 === hash : true })
    } catch { checks.push({ kind: 'file', path: entry.path, passed: false }) }
  }
  for (const command of profile.commands ?? []) {
    signal?.throwIfAborted()
    // Never fall back to a shell subprocess: this capability must be supplied by the trusted host.
    if (!service?.run) { checks.push({ kind: 'command', status: 'unavailable' }); continue }
    const result = await service.run({ argv: command.argv, cwd: root, timeoutMs: command.timeoutMs ?? 30000, signal })
    checks.push({ kind: 'command', argv: command.argv, exitCode: result.exitCode, passed: result.exitCode === 0, evidenceRef: result.evidenceRef ?? null })
  }
  const status = checks.some(c => c.passed === false) ? 'failed' : checks.some(c => c.status === 'unavailable') ? 'unavailable' : checks.length ? 'passed' : 'not_configured'
  return { status, profileHash: digest(profile), checks, artifacts }
}
