// `stolik chat get` and `stolik chat recent` (read-only): find a message in the chat log, or list the last messages.
// Pure parsing and filtering are here; the file reads are small wrappers, so the rules are tested on temp files.
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chatLogRoot, currentTgConfig } from '../config.ts'
import { readTail } from '../adapters/files.ts'
import { localDay, localTime, parseJsonl, type ChatLine } from '../brain/chatlog.ts'
import { parseSince } from '../brain/observe.ts'
import type { MessageId } from '../brain/chat-types.ts'
import { tgMsg } from '../adapters/chat/tg-ids.ts'
import { isWellFormedId } from '../adapters/legacy-ids.ts'

export const CHAT_MAX_CHAIN = 10
export const CHAT_MAX_RECENT = 200
export const CHAT_CUT_CHARS = 500

export type ChatQuery =
  | { cmd: 'get'; id: MessageId; chain: number }
  | { cmd: 'recent'; n: number; session: string | null; grep: string | null; sinceMs: number | null; full: boolean }

// `7068` or `tg:7068` is a Telegram id. Other ids (the reply_to of another platform) are taken as they are when well formed.
export function parseMessageId(s: string): MessageId | null {
  if (/^(tg:)?\d+$/.test(s)) return tgMsg(Number(s.replace(/^tg:/, '')))
  return isWellFormedId(s) ? (s as MessageId) : null
}

// The arguments after `stolik chat`. Returns the query, or a message saying what is wrong.
export function parseChatArgs(args: string[]): ChatQuery | string {
  const [sub, ...rest] = args
  if (sub === 'get') {
    let id: MessageId | null = null
    let chain = 0
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if (a === '--chain') {
        const n = Number(rest[++i])
        if (!Number.isInteger(n) || n < 0 || n > CHAT_MAX_CHAIN) return `--chain takes a number from 0 to ${CHAT_MAX_CHAIN}`
        chain = n
      } else if (a.startsWith('-')) {
        return `unknown option ${a}`
      } else if (id === null) {
        id = parseMessageId(a)
        if (id === null) return `not a message id: ${a} (use 7068 or tg:7068)`
      } else {
        return `unexpected argument ${a}`
      }
    }
    if (id === null) return 'usage: stolik chat get <id> [--chain N]'
    return { cmd: 'get', id, chain }
  }
  if (sub === 'recent') {
    const q = { cmd: 'recent' as const, n: 20, session: null as string | null, grep: null as string | null, sinceMs: null as number | null, full: false }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      const eq = a.indexOf('=')
      const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a
      const inline = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : undefined
      const value = (): string | undefined => inline ?? rest[++i]
      switch (flag) {
        case '-n': {
          const n = Number(value())
          if (!Number.isInteger(n) || n < 1 || n > CHAT_MAX_RECENT) return `-n takes a number from 1 to ${CHAT_MAX_RECENT}`
          q.n = n
          break
        }
        case '--session': {
          const v = value()
          if (!v) return '--session needs a session name'
          q.session = v
          break
        }
        case '--grep': {
          const v = value()
          if (v === undefined || v === '') return '--grep needs some text'
          q.grep = v
          break
        }
        case '--since': {
          const ms = parseSince(value() ?? '')
          if (ms === null) return '--since takes a number and a unit: s, m, h or d (for example 2h)'
          q.sinceMs = ms
          break
        }
        case '--full':
          q.full = true
          break
        default:
          return `unknown option ${a}`
      }
    }
    return q
  }
  return 'usage: stolik chat get <id> [--chain N] | stolik chat recent [-n 20] [--session NAME] [--grep TEXT] [--since 2h] [--full]'
}

// The message with this id. The newest line wins when a file holds two lines with one id.
export function findMessage(lines: readonly ChatLine[], id: MessageId): ChatLine | null {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].tg_message_id === id) return lines[i]
  return null
}

// The message and the messages it replies to, up to `chain` steps. `find` looks a message up by id. Stops at a reply
// that is not found; that reply's id is kept in `missing` on the last step.
export function chainWith(find: (id: MessageId) => ChatLine | null, start: ChatLine, chain: number): ChainStep[] {
  const out: ChainStep[] = [{ line: start, missing: null }]
  let cur = start
  for (let step = 0; step < chain && cur.reply_to !== null; step++) {
    const parent = find(cur.reply_to)
    if (parent === null) {
      out[out.length - 1].missing = cur.reply_to
      break
    }
    out.push({ line: parent, missing: null })
    cur = parent
  }
  return out
}

export type ChainStep = { line: ChatLine; missing: MessageId | null }

// The last lines (oldest first) that match the filters: a session name, a text part (case-insensitive) and a time window.
export function recentLines(lines: readonly ChatLine[], q: { n: number; session: string | null; grep: string | null; sinceMs: number | null }, nowMs: number): ChatLine[] {
  const needle = q.grep === null ? null : q.grep.toLowerCase()
  const hits = lines
    .filter((l) => q.session === null || l.target?.name === q.session)
    .filter((l) => needle === null || l.text.toLowerCase().includes(needle))
    .filter((l) => q.sinceMs === null || l.ts >= nowMs - q.sinceMs)
    .sort((a, b) => a.ts - b.ts)
  return hits.slice(-q.n)
}

// The header line of a message: local day and time, direction, target, kind, id and reply_to.
export function headerLine(l: ChatLine): string {
  const target = l.target ? ` ${l.target.type} ${l.target.name}` : ''
  const kind = l.kind ? ` (${l.kind})` : ''
  const id = l.tg_message_id ? ` #${l.tg_message_id.replace(/^tg:/, '')}` : ''
  const reply = l.reply_to ? ` reply_to #${l.reply_to.replace(/^tg:/, '')}` : ''
  const files = l.attachments.length > 0 ? ` attachments: ${l.attachments.join(', ')}` : ''
  return `${localDay(l.ts)} ${localTime(l.ts)} ${l.dir}${target}${kind}${id}${reply}${files}`
}

// Text cut to CHAT_CUT_CHARS characters unless `full`. Newlines are kept.
export function cutText(text: string, full: boolean): string {
  if (full || text.length <= CHAT_CUT_CHARS) return text
  return text.slice(0, CHAT_CUT_CHARS) + '…'
}

// ---------- file reads (thin wrappers) ----------

// The monthly log files under the root, newest month first.
export function monthFiles(root: string): string[] {
  let names: string[]
  try {
    names = readdirSync(join(root, 'log'))
  } catch {
    return []
  }
  return names.filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort().reverse().map((n) => join(root, 'log', n))
}

// Searches the monthly files, newest first, and stops at the first hit.
export function findInLog(root: string, id: MessageId): ChatLine | null {
  for (const file of monthFiles(root)) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const hit = findMessage(parseJsonl(text), id)
    if (hit !== null) return hit
  }
  return null
}

// The lines of the newest two month files (enough for any recent window in practice), read from their tails.
export function recentSource(root: string): ChatLine[] {
  const lines: ChatLine[] = []
  for (const file of monthFiles(root).slice(0, 2)) {
    try {
      lines.push(...parseJsonl(readTail(file)))
    } catch {
      // Unreadable month: nothing from it.
    }
  }
  return lines
}

// ---------- command ----------

export function runChatCommand(args: string[], out: (s: string) => void, err: (s: string) => void): number {
  const q = parseChatArgs(args)
  if (typeof q === 'string') {
    err(q)
    return 2
  }
  let root: string
  try {
    root = chatLogRoot(currentTgConfig(), homedir())
  } catch (e) {
    err(`stolik chat: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  if (q.cmd === 'get') {
    const hit = findInLog(root, q.id)
    if (hit === null) {
      err(`${q.id} is not in the chat log`)
      return 1
    }
    // A reply may be in an older month: each step searches all the months.
    const steps = chainWith((id) => findInLog(root, id), hit, q.chain)
    steps.forEach((s, i) => {
      if (i > 0) out('---')
      out(headerLine(s.line))
      out(s.line.text)
      if (s.missing !== null) out(`reply_to ${s.missing} is not in the chat log`)
    })
    return 0
  }
  const lines = recentLines(recentSource(root), q, Date.now())
  for (const l of lines) {
    out(headerLine(l))
    out(cutText(l.text, q.full))
  }
  return 0
}
