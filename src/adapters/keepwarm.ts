// The keep-warm window of a session, read from the cache-tax mod's store. The mod pings a session's prompt cache while its
// window is open, and it writes `"deadline:<session id>": <epoch ms>` into ~/.claude/plugins/store/cache-tax_*.json. A
// deadline in the future means the mod still keeps the session warm. This module only reads; it never writes the store.
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_ID_RE, sessionPane, transcriptPath } from './transcripts.ts'
import { typeCommand, type TmuxRun } from './tmux.ts'

const STORE_DIR = ['.claude', 'plugins', 'store']
const STORE_FILE_PREFIX = 'cache-tax_'
// The longest a deadline may lie ahead: 168 h, the mod's own maximum for `always`, plus 5 min of slack. A later value is
// corrupt and is ignored, so it cannot keep a session open forever.
const KEEPWARM_MAX_MS = 168 * 60 * 60 * 1000 + 5 * 60 * 1000

// The deadline (epoch ms) the mod holds for a session, or null when there is none: no session id that fits the hooks'
// shape, no store file, a bad JSON file, or a value that is not a positive finite number. Never throws. When several
// store files hold a deadline for the session, the latest one counts. A deadline more than 168 h + 5 min past `now` is corrupt
// and is skipped.
export function keepwarmUntil(home: string, sessionId: string | null, now: number = Date.now()): number | null {
  if (sessionId === null || !SESSION_ID_RE.test(sessionId)) return null
  const key = `deadline:${sessionId}`
  const dir = join(home, ...STORE_DIR)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  let latest: number | null = null
  for (const name of names) {
    if (!name.startsWith(STORE_FILE_PREFIX) || !name.endsWith('.json')) continue
    const value = deadlineIn(join(dir, name), key)
    if (value !== null && value <= now + KEEPWARM_MAX_MS && (latest === null || value > latest)) latest = value
  }
  return latest
}

// The deadline under `key` in one store file, or null when the file is unreadable or the value is not usable.
function deadlineIn(path: string, key: string): number | null {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const v = (data as Record<string, unknown>)[key]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}

export type KeepwarmOutcome =
  | { kind: 'answered'; text: string }
  | { kind: 'no-answer' }
  | { kind: 'refused'; reason: 'unsent-text' | 'no-prompt' | 'prompt-changed' | 'copy-mode' }
  | { kind: 'failed'; error: string }

export type KeepwarmTarget = { tmux: string; cwd: string; sessionId: string | null }
export type KeepwarmOptions = { run?: TmuxRun; sleep?: (ms: number) => Promise<void>; now?: () => number }

// The answer is read from the transcript every ANSWER_POLL_MS, for at most ANSWER_MS after the command is typed.
const ANSWER_MS = 5000
const ANSWER_POLL_MS = 250
const ANSWER_PREFIX = 'cache-tax: '
const ANSWER_RE = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/

// Types `command` into the session's tmux pane, then waits up to 5 s for the cache-tax answer in its transcript. The answer
// is the first complete local-command line added after the command was typed. Never throws.
export async function sendKeepwarm(
  home: string,
  target: KeepwarmTarget,
  command: string,
  opts: KeepwarmOptions = {},
): Promise<KeepwarmOutcome> {
  try {
    const path = transcriptPath(home, target.cwd, target.sessionId)
    if (path === null) return { kind: 'failed', error: 'no transcript for the session' }
    const start = transcriptSize(path)
    // The session's own pane when its live claude file names one on this tmux session; else the named session's active pane.
    const pane = target.sessionId === null ? null : sessionPane(home, target.sessionId, target.tmux)
    const typed = await typeCommand(target.tmux, command, { run: opts.run, sleep: opts.sleep, pane })
    if (typed.kind !== 'sent') return typed
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const now = opts.now ?? Date.now
    const deadline = now() + ANSWER_MS
    for (;;) {
      await sleep(ANSWER_POLL_MS)
      const text = answerSince(path, start)
      if (text !== null) return { kind: 'answered', text }
      if (now() >= deadline) return { kind: 'no-answer' }
    }
  } catch (err) {
    return { kind: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}

// The transcript's size in bytes, 0 when it does not exist yet.
function transcriptSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

// The cache-tax answer in the bytes added to the transcript after `start`, or null. A partial last line is left out, and so
// is a first line that began before `start`. Never throws.
function answerSince(path: string, start: number): string | null {
  let fd: number | null = null
  try {
    const size = statSync(path).size
    if (size <= start) return null
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(size - start)
    const got = readSync(fd, buf, 0, buf.length, start)
    const before = Buffer.alloc(1)
    const prev = start > 0 && readSync(fd, before, 0, 1, start - 1) === 1 ? before[0] : 10
    const lines = buf.subarray(0, got).toString('utf8').split('\n')
    lines.pop()
    if (prev !== 10) lines.shift()
    for (const line of lines) {
      const text = answerIn(line)
      if (text !== null) return text
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

// The text of one transcript line when it is a cache-tax local-command answer, else null.
function answerIn(line: string): string | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof rec !== 'object' || rec === null) return null
  const r = rec as Record<string, unknown>
  if (r.type !== 'system' || r.subtype !== 'local_command' || typeof r.content !== 'string') return null
  const m = ANSWER_RE.exec(r.content)
  if (m === null || !m[1].startsWith(ANSWER_PREFIX)) return null
  return m[1].slice(ANSWER_PREFIX.length).trim()
}
