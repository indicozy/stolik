// `stolik chat get` and `stolik chat recent` (read-only): find a message in the chat log, or list the last messages.
// Pure parsing and filtering are here; the file reads are small wrappers, so the rules are tested on temp files.
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chatLogRoot, currentTgConfig, STATE_DIR, type TgConfig } from '../config.ts'
import { DB_FILE, ReadOnlyStore } from '../adapters/store-sqlite.ts'
import { readTail } from '../adapters/files.ts'
import { openMessages } from '../adapters/messages-sqlite.ts'
import { next } from '../brain/inbox.ts'
import type { InboxRow } from '../brain/messages-types.ts'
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
  | { cmd: 'pending' }
  | { cmd: 'recent'; n: number; session: string | null; grep: string | null; sinceMs: number | null; full: boolean }

// The internal chat number of a supergroup id ("tg:-100…" or "-100…"), without the -100 prefix; null for anything else.
export function chatInternalOf(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const digits = String(raw).replace(/^tg:/, '')
  if (!/^-100\d+$/.test(digits)) return null
  return digits.slice(4)
}

// The internal chat number of the home chat, as it appears in t.me/c/<n>/... links. Config homeId first, then config
// groupId, then `stored` (the id /bind saved in the store). Null when none of them is a supergroup id.
export function homeChatInternal(cfg: Pick<TgConfig, 'groupId' | 'chat'>, stored: string | null = null): string | null {
  return chatInternalOf(cfg.chat?.telegram?.homeId ?? cfg.groupId ?? stored)
}

// The home chat's internal number, or null when it is not known. /bind saves the home only in the store, so when the
// config names none, the store is read read-only (the CLI and the channel server both run beside the router).
export function safeHomeInternal(): string | null {
  let cfg: TgConfig
  try {
    cfg = currentTgConfig()
  } catch {
    return null
  }
  const fromConfig = homeChatInternal(cfg)
  if (fromConfig !== null) return fromConfig
  try {
    return chatInternalOf(new ReadOnlyStore(join(STATE_DIR, DB_FILE)).readGroupId())
  } catch {
    return null
  }
}

// A message reference: `via` says what it is. 'home' is a link to the home chat (t.me/c/<n>/...), 'username' a public
// t.me/<name>/<msg> link (its chat cannot be checked here), 'id' a plain id. An error names a link to another chat.
export type MessageRef = { id: MessageId; via: 'id' | 'home' | 'username' } | { error: string }

// `7068` or `tg:7068` is a Telegram id. `https://t.me/c/<n>/<msg>` and `https://t.me/c/<n>/<topic>/<msg>` are links to
// the chat whose internal number is `home`; `t.me/<name>/<msg>` (with an optional topic) is a public-username link.
// Other ids (the reply_to of another platform) are taken as they are when well formed. Null: not a reference at all.
export function parseMessageRef(s: string, home: string | null = null): MessageRef | null {
  if (/^(tg:)?\d+$/.test(s)) return { id: tgMsg(Number(s.replace(/^tg:/, ''))), via: 'id' }
  const link = /^(?:https?:\/\/)?(?:www\.)?t\.me\/([^?#]+)(?:[?#].*)?$/.exec(s.trim())
  if (link !== null) {
    const parts = link[1].replace(/\/+$/, '').split('/')
    const msg = parts[parts.length - 1]
    if (parts[0] === 'c') {
      if (parts.length !== 3 && parts.length !== 4) return null
      if (!/^\d+$/.test(parts[1]) || !/^\d+$/.test(msg)) return null
      // With no known home chat, any /c/ link is accepted: the message id is looked up in the log, which holds only the
      // home chat, so a message from another chat simply is not found.
      if (home !== null && parts[1] !== home) return { error: 'that link is to another chat; stolik only has its own chat log' }
      return { id: tgMsg(Number(msg)), via: 'home' }
    }
    if (parts.length !== 2 && parts.length !== 3) return null
    if (!/^[A-Za-z0-9_]{4,}$/.test(parts[0]) || !/^\d+$/.test(msg)) return null
    return { id: tgMsg(Number(msg)), via: 'username' }
  }
  return isWellFormedId(s) ? { id: s as MessageId, via: 'id' } : null
}

// The message id a reference names, or null (see parseMessageRef). Other chats' links give null too.
export function parseMessageId(s: string, home: string | null = null): MessageId | null {
  const ref = parseMessageRef(s, home)
  return ref !== null && 'id' in ref ? ref.id : null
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
        const ref = parseMessageRef(a, safeHomeInternal())
        if (ref === null) return `not a message id: ${a} (use 7068, tg:7068 or a t.me link)`
        if ('error' in ref) return ref.error
        id = ref.id
      } else {
        return `unexpected argument ${a}`
      }
    }
    if (id === null) return 'usage: stolik chat get <id|tg:id|t.me link> [--chain N]'
    return { cmd: 'get', id, chain }
  }
  if (sub === 'pending' && rest.length === 0) return { cmd: 'pending' }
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
  return 'usage: stolik chat get <id|tg:id|t.me link> [--chain N] | stolik chat recent [-n 20] [--session NAME] [--grep TEXT] [--since 2h] [--full] | stolik chat pending'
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

// The `stolik chat get` output for a message and its reply chain, one entry per printed line. Null when the message is not
// in the log. A reply may be in an older month: each step searches all the months.
export function chatGetLines(root: string, id: MessageId, chain: number): string[] | null {
  const hit = findInLog(root, id)
  if (hit === null) return null
  const lines: string[] = []
  chainWith((x) => findInLog(root, x), hit, chain).forEach((s, i) => {
    if (i > 0) lines.push('---')
    lines.push(headerLine(s.line), s.line.text)
    if (s.missing !== null) lines.push(`reply_to ${s.missing} is not in the chat log`)
  })
  return lines
}

// The messages the router has not finished with, oldest first: when each came, its id, what it waits for, for which
// session, and the start of its text.
export function pendingLines(rows: readonly InboxRow[]): string[] {
  return rows.map((r) => {
    const text = 'text' in r.payload ? r.payload.text.replace(/\s+/g, ' ') : '(tap)'
    const session = r.target?.name ? ` ${r.target.name}` : ''
    return `${localDay(r.receivedAt)} ${localTime(r.receivedAt)} ${r.messageId ?? r.intakeKey} ${r.reason ?? r.state}${session}: ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`
  })
}

// At most this many open messages are listed by /pending.
export const PENDING_MAX = 20

// How long ago, in the largest unit that fits: "40 s", "5 min", "3 h".
function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min`
  return `${Math.floor(s / 3600)} h`
}

// The open messages for the owner (the /pending command), oldest first: one line each with its age, why it waits, the
// project and the first 60 characters. At most PENDING_MAX lines; the rest is counted.
export function pendingText(rows: readonly InboxRow[], now: number): string {
  const open = rows.filter((r) => r.kind !== 'press')
  if (open.length === 0) return 'No open messages.'
  const lines = open.slice(0, PENDING_MAX).map((r) => {
    const flat = 'text' in r.payload ? r.payload.text.replace(/\s+/g, ' ').trim() : ''
    const chars = Array.from(flat)
    const text = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : flat || `(${'kind' in r.payload ? r.payload.kind : 'message'})`
    const project = r.target?.name ? `, ${r.target.name}` : ''
    return `${ageText(now - r.receivedAt)}, ${r.reason ?? r.state}${project}: ${text}`
  })
  if (open.length > PENDING_MAX) lines.push(`… and ${open.length - PENDING_MAX} more`)
  return lines.join('\n')
}

// ---------- command ----------

export function runChatCommand(args: string[], out: (s: string) => void, err: (s: string) => void): number {
  const q = parseChatArgs(args)
  if (typeof q === 'string') {
    err(q)
    return 2
  }
  if (q.cmd === 'pending') {
    const store = openMessages(STATE_DIR, { next, readOnly: true })
    const lines = pendingLines(store.open())
    store.close()
    if (lines.length === 0) out('No open messages.')
    lines.forEach(out)
    return 0
  }
  let root: string
  try {
    root = chatLogRoot(currentTgConfig(), homedir())
  } catch (e) {
    err(`stolik chat: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  if (q.cmd === 'get') {
    const lines = chatGetLines(root, q.id, q.chain)
    if (lines === null) {
      err(`${q.id} is not in the chat log`)
      return 1
    }
    lines.forEach(out)
    return 0
  }
  const lines = recentLines(recentSource(root), q, Date.now())
  for (const l of lines) {
    out(headerLine(l))
    out(cutText(l.text, q.full))
  }
  return 0
}
