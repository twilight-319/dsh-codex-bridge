/**
 * Context gathering for the advisor: the Codex turn is text-only (the local
 * Windows sandbox cannot start child processes), so the bridge reads the repo
 * itself and hands Codex exactly the facts the decision needs.
 *
 * @module @local/dsh-codex-bridge/context
 */
import { execFile } from 'node:child_process'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const GIT_TIMEOUT_MS = 15_000
const PER_FILE_CHARS = 30_000
const PER_DIR_ENTRIES = 60

function git(cwd, args) {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      { timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => resolvePromise(error ? null : String(stdout).trimEnd()),
    )
  })
}

function inside(root, target) {
  const back = relative(root, target)
  return back !== '..' && !back.startsWith('..' + sep) && !isAbsolute(back)
}

const MAX_RANGE_SCAN_BYTES = 4 * 1024 * 1024

async function readCapped(path, info, cap, range) {
  if (!info.isFile()) return null
  const limit = range ? Math.max(cap * 4, MAX_RANGE_SCAN_BYTES) : cap * 4
  if (!range && info.size > limit) return `(skipped: ${Math.round(info.size / 1024)} KiB is too large)`
  const file = await open(path, 'r')
  const readLimit = range ? Math.min(info.size, limit) : limit
  const buffer = Buffer.allocUnsafe(readLimit + 1)
  let read = 0
  try {
    if (!(await file.stat()).isFile()) return null
    while (read < buffer.length) {
      const { bytesRead } = await file.read(buffer, read, buffer.length - read)
      if (bytesRead === 0) break
      read += bytesRead
    }
  } finally {
    await file.close()
  }
  if (!range && read > limit) return '(skipped: file exceeds the size limit)'
  const hitScanCap = range && read > limit
  const bytes = buffer.subarray(0, Math.min(read, limit))
  if (bytes.includes(0)) return '(skipped: binary file)'
  let text = bytes.toString('utf8')
  if (range) {
    const lines = text.replace(/(?:\r\n|\n|\r)$/, '').split(/\r\n|\n|\r/)
    if (hitScanCap && range.endLine > lines.length) return `(skipped: requested lines exceed the ${Math.round(limit / 1024)} KiB scan limit)`
    if (range.startLine > lines.length) return '(skipped: start line is beyond the end of the file)'
    text = lines.slice(range.startLine - 1, range.endLine).join('\n')
  }
  return text.length > cap ? `${text.slice(0, cap)}\n…(truncated, ${text.length - cap} chars omitted)` : text
}

/**
 * Read the requested paths (files or directories) into labelled text blocks.
 * @returns {Promise<string>} concatenated `<file path=...>...</file>` blocks
 */
export async function gatherFiles(cwd, paths, budget = 120_000, fileRanges = []) {
  const selections = [...fileRanges, ...(paths ?? []).map(path => ({ path }))]
  const blocks = []
  let used = 0
  const root = await realpath(cwd)
  for (const { path, startLine, endLine } of selections) {
    if (typeof path !== 'string' || path.trim() === '') continue
    const range = startLine === undefined ? null : { startLine, endLine }
    const name = path.trim().replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r|\n/g, ' ')
    const heading = `<file path="${name}"${range ? ` lines="${startLine}-${endLine}"` : ''}>\n`
    const cap = Math.floor(Math.min(PER_FILE_CHARS, budget - used - heading.length - 64))
    if (cap <= 0) break
    let body
    try {
      const target = await realpath(resolve(cwd, path.trim()))
      if (!inside(root, target)) continue
      const info = await stat(target)
      if (info.isDirectory() && range) {
        body = '(skipped: line ranges require a file)'
      } else if (info.isDirectory()) {
        const entries = (await readdir(target, { withFileTypes: true }))
          .slice(0, PER_DIR_ENTRIES)
          .map((entry) => `${entry.name}${entry.isDirectory() ? '/' : ''}`)
        body = `(directory listing)\n${entries.join('\n')}`
      } else {
        body = await readCapped(target, info, cap, range)
      }
    } catch (error) {
      body = `(unreadable: ${error instanceof Error ? error.message : String(error)})`
    }
    const block = `${heading}${body ?? '(empty)'}\n</file>`
    if (used + block.length > budget) {
      const notice = `(remaining files omitted: context budget ${budget} chars reached)`
      if (used + notice.length <= budget) blocks.push(notice)
      break
    }
    used += block.length + 2
    blocks.push(block)
  }
  return blocks.join('\n\n')
}

/**
 * Build the diff under review for one target.
 * @param {'worktree'|'staged'|'files'} target
 * @param {string[]} paths
 * @returns {Promise<string>} unified diff plus untracked-file contents
 */
export async function gatherDiff(cwd, target, paths = [], budget = 160_000, fileRanges = []) {
  const scoped = paths.filter((path) => typeof path === 'string' && path.trim() !== '')
  const parts = []
  if (target === 'staged') {
    const staged = await git(cwd, ['diff', '--no-color', '--cached', ...(scoped.length ? ['--', ...scoped] : [])])
    if (staged) parts.push(staged)
  } else if (target === 'files' || fileRanges.length > 0 && scoped.length === 0) {
    if (!scoped.length && !fileRanges.length) throw new Error('codex_review with target "files" needs at least one path')
    const files = await gatherFiles(cwd, scoped, Math.min(60_000, budget), fileRanges)
    if (fileRanges.length > 0) parts.push(files)
    if (scoped.length > 0) {
      const diff = await git(cwd, ['diff', '--no-color', 'HEAD', '--', ...scoped])
      if (diff) parts.push(diff)
    }
    if (fileRanges.length === 0) parts.push(files)
  } else {
    if (fileRanges.length > 0) parts.push(await gatherFiles(cwd, [], Math.min(60_000, budget), fileRanges))
    const working = await git(cwd, ['diff', '--no-color', 'HEAD', ...(scoped.length ? ['--', ...scoped] : [])])
    if (working) parts.push(working)
    const untracked = await git(cwd, ['ls-files', '--others', '--exclude-standard', ...(scoped.length ? ['--', ...scoped] : [])])
    const files = (untracked ?? '').split(/\r?\n/).filter((file) => file.trim() !== '').slice(0, 20)
    if (files.length > 0) {
      parts.push(`<untracked_files>\n${files.join('\n')}\n</untracked_files>`)
      parts.push(await gatherFiles(cwd, files, 60_000))
    }
  }
  const diff = parts.filter(Boolean).join('\n\n')
  if (diff === '') return '(no diff: the working tree is clean for this target)'
  if (diff.length <= budget) return diff
  const marker = '\n…(diff truncated)'
  return budget > marker.length ? diff.slice(0, budget - marker.length) + marker : diff.slice(0, budget)
}
