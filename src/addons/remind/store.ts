// Remind item store: a JSON file written atomically, and the due logic. An item fires once when it is due; a once item is
// then dropped, a repeating item gets its next future run. A reminder missed for a while fires once, marked late. A task
// missed for longer than its catch-up window is not fired: it is asked about (an open question, `missed`), see takeDue.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { nextRun, type Schedule } from './cron.ts'

export type Item = {
  id: string
  kind: 'remind' | 'task'
  text: string
  schedule: Schedule
  nextRun: number
  createdAt: number
  dir?: string
  // The due time of a missed task run that is still open as a question. Set means the item is asked about, not fired.
  missed?: number
}

// A fire more than this past its due time is marked late in the message.
export const LATE_MS = 120_000

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

function isSchedule(v: unknown): v is Schedule {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Record<string, unknown>
  if (s.kind === 'once') return typeof s.at === 'number'
  if (s.kind === 'cron') return typeof s.expr === 'string'
  return false
}

function isItem(v: unknown): v is Item {
  if (typeof v !== 'object' || v === null) return false
  const i = v as Record<string, unknown>
  return (
    typeof i.id === 'string' &&
    (i.kind === 'remind' || i.kind === 'task') &&
    typeof i.text === 'string' &&
    isSchedule(i.schedule) &&
    typeof i.nextRun === 'number' &&
    typeof i.createdAt === 'number' &&
    (i.dir === undefined || typeof i.dir === 'string') &&
    (i.missed === undefined || typeof i.missed === 'number')
  )
}

// Items from the file. A missing file is an empty list. Every valid item is kept; an invalid one is skipped with a stderr
// line. A file that is not valid JSON or not an array is renamed aside (`<path>.bad-<ms>`), so the next save cannot
// overwrite the owner's data, and the load is an empty list.
export function loadItems(path: string): Item[] {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  if (!Array.isArray(parsed)) {
    const backup = `${path}.bad-${Date.now()}`
    try {
      renameSync(path, backup)
      process.stderr.write(`remind: ${path} is not a list of items, moved aside to ${backup}\n`)
    } catch {
      process.stderr.write(`remind: ${path} is not a list of items and could not be moved aside\n`)
    }
    return []
  }
  const items: Item[] = []
  parsed.forEach((v: unknown, i: number) => {
    if (isItem(v)) items.push(v)
    else process.stderr.write(`remind: skipped invalid item ${i} in ${path}\n`)
  })
  return items
}

// Writes the items to a temp file, then renames it over the real one, so a crash never leaves half a file.
export function saveItems(path: string, items: Item[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify(items, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, path)
}

const CATCH_UP_MIN_MS = 120_000
const CATCH_UP_MAX_MS = 2 * 3_600_000

// How late a task may run and still fire: half its interval, from two minutes to two hours. A once task has no interval,
// so two hours.
export function catchUpMs(item: Item): number {
  if (item.schedule.kind === 'once') return CATCH_UP_MAX_MS
  const next = nextRun(item.schedule, item.nextRun)
  if (next === null) return CATCH_UP_MAX_MS
  return Math.min(CATCH_UP_MAX_MS, Math.max(CATCH_UP_MIN_MS, (next - item.nextRun) / 2))
}

// Items due at `now`. Each due reminder fires once (`late` when more than LATE_MS past due). A due task fires once, unless
// it is more than catchUpMs late: then it is asked about instead (`ask`), and kept with `missed` set to its due time. A
// repeating task moves to its next future run at once, so the question never blocks it; a once task keeps its time.
// A once item with an open question is kept as it is, never fired by itself. A repeating item with an open question fires
// on its next run, which clears the marker. A once item is dropped after it fires; a cron item is kept with its next run
// after `now` (dropped if there is none). Not-due items are kept unchanged.
export function takeDue(
  items: Item[],
  now: number,
): { fire: Array<{ item: Item; late: boolean }>; ask: Item[]; keep: Item[] } {
  const fire: Array<{ item: Item; late: boolean }> = []
  const ask: Item[] = []
  const keep: Item[] = []
  for (const item of items) {
    if (item.nextRun > now || (item.missed !== undefined && item.schedule.kind === 'once')) {
      keep.push(item)
      continue
    }
    const next = nextRun(item.schedule, now)
    if (item.kind === 'task' && now - item.nextRun > catchUpMs(item)) {
      const marked: Item = { ...item, nextRun: next ?? item.nextRun, missed: item.nextRun }
      ask.push(marked)
      keep.push(marked)
      continue
    }
    fire.push({ item, late: now - item.nextRun > LATE_MS })
    if (next !== null) {
      const again: Item = { ...item, nextRun: next }
      delete again.missed
      keep.push(again)
    }
  }
  return { fire, ask, keep }
}

// The owner's answer to an open question. `due` is the missed run to start on Run now (the marker removed). `keep` is the
// store after the answer: a once item is dropped, a repeating item stays with its next run (already moved when it was
// asked). Null when no question is open for the id, so a press on an old button does nothing.
export function answerMissed(items: Item[], id: string): { due: Item; keep: Item[] } | null {
  const item = items.find((i) => i.id === id && i.missed !== undefined)
  if (!item) return null
  const due: Item = { ...item }
  delete due.missed
  const keep: Item[] = []
  for (const i of items) {
    if (i !== item) keep.push(i)
    else if (item.schedule.kind !== 'once') keep.push(due)
  }
  return { due, keep }
}

// A short random id for an item (also used in button data, so it stays 8 characters).
export function newId(): string {
  return Array.from(randomBytes(8), (b) => ID_CHARS[b % ID_CHARS.length]).join('')
}
