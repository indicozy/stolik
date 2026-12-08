import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  chainWith, cutText, findInLog, headerLine, monthFiles, parseChatArgs, parseMessageId, recentLines, CHAT_CUT_CHARS,
} from '../src/cli/chat.ts'
import { jsonlLine, newChatLine, parseJsonl, type ChatLine } from '../src/brain/chatlog.ts'
import { prepare } from '../src/router/deliver.ts'
import { tgChat, tgMsg, tgThread, tgUser } from '../src/adapters/chat/tg-ids.ts'
import type { Inbound } from '../src/brain/chat-types.ts'
import type { Router } from '../src/router/core.ts'
import { ISOLATED_ROOT } from './helpers/isolate.ts'

const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi, 0).getTime()

// A chat log root under the isolated folder, with the given month files written as JSONL.
function logRoot(name: string, months: Record<string, ChatLine[]>): string {
  const root = join(ISOLATED_ROOT, name)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'log'), { recursive: true })
  for (const [month, lines] of Object.entries(months)) {
    writeFileSync(join(root, 'log', `${month}.jsonl`), lines.map(jsonlLine).join(''))
  }
  return root
}

const inLine = (ts: number, id: number, text: string, extra: Partial<ChatLine> = {}): ChatLine =>
  newChatLine({ ts, dir: 'in', kind: 'text', text, tg_message_id: tgMsg(id), ...extra })
const outLine = (ts: number, id: number, text: string, extra: Partial<ChatLine> = {}): ChatLine =>
  newChatLine({ ts, dir: 'out', kind: 'response', text, tg_message_id: tgMsg(id), ...extra })

test('ids: 7068 and tg:7068 are the same Telegram id; junk is refused', () => {
  assert.equal(parseMessageId('7068'), 'tg:7068')
  assert.equal(parseMessageId('tg:7068'), 'tg:7068')
  assert.equal(parseMessageId('abc'), null)
  assert.equal(parseMessageId(''), null)
})

test('get arguments: the id and --chain, with the limits', () => {
  assert.deepEqual(parseChatArgs(['get', '7068']), { cmd: 'get', id: 'tg:7068', chain: 0 })
  assert.deepEqual(parseChatArgs(['get', 'tg:7068', '--chain', '3']), { cmd: 'get', id: 'tg:7068', chain: 3 })
  assert.equal(typeof parseChatArgs(['get', '7068', '--chain', '11']), 'string')
  assert.equal(typeof parseChatArgs(['get']), 'string')
  assert.equal(typeof parseChatArgs(['get', 'nope']), 'string')
})

test('recent arguments: defaults, the limit of 200, and the time window', () => {
  assert.deepEqual(parseChatArgs(['recent']), { cmd: 'recent', n: 20, session: null, grep: null, sinceMs: null, full: false })
  assert.deepEqual(parseChatArgs(['recent', '-n', '5', '--session', 'proj', '--grep', 'skill', '--since', '2h', '--full']), {
    cmd: 'recent', n: 5, session: 'proj', grep: 'skill', sinceMs: 7_200_000, full: true,
  })
  assert.equal(typeof parseChatArgs(['recent', '-n', '201']), 'string')
  assert.equal(typeof parseChatArgs(['recent', '--since', 'soon']), 'string')
})

test('get from the files: both id forms, the newest month first, a missing id', () => {
  const root = logRoot('chat-get', {
    '2026-11': [inLine(at(2026, 11, 20, 9, 0), 100, 'old one'), inLine(at(2026, 11, 21, 9, 0), 7068, 'same id, older month')],
    '2026-12': [inLine(at(2026, 12, 7, 9, 0), 7068, 'same id, newer month'), outLine(at(2026, 12, 7, 9, 1), 7069, 'reply')],
  })
  assert.deepEqual(monthFiles(root).map((f) => f.split('/').pop()), ['2026-12.jsonl', '2026-11.jsonl'])
  assert.equal(findInLog(root, parseMessageId('7068')!)?.text, 'same id, newer month')
  assert.equal(findInLog(root, parseMessageId('tg:100')!)?.text, 'old one')
  assert.equal(findInLog(root, parseMessageId('tg:999')!), null)
  assert.equal(findInLog(join(ISOLATED_ROOT, 'no-such-root'), 'tg:1' as never), null)
})

test('get --chain: follows reply_to upward across months, stops at the limit and at a missing message', () => {
  const root = logRoot('chat-chain', {
    '2026-11': [inLine(at(2026, 11, 30, 9, 0), 1, 'first question')],
    '2026-12': [
      inLine(at(2026, 12, 1, 9, 0), 2, 'owner reply', { reply_to: tgMsg(1) }),
      inLine(at(2026, 12, 2, 9, 0), 3, 'owner again', { reply_to: tgMsg(2) }),
      inLine(at(2026, 12, 3, 9, 0), 4, 'lost reply', { reply_to: tgMsg(404) }),
    ],
  })
  const find = (id: string) => findInLog(root, id as never)
  const start = find('tg:3')!
  const one = chainWith(find, start, 1)
  assert.deepEqual(one.map((s) => s.line.text), ['owner again', 'owner reply'])
  assert.equal(one[1].missing, null)
  const all = chainWith(find, start, 10)
  assert.deepEqual(all.map((s) => s.line.text), ['owner again', 'owner reply', 'first question'])
  const lost = chainWith(find, find('tg:4')!, 3)
  assert.deepEqual(lost.map((s) => s.line.text), ['lost reply'])
  assert.equal(lost[0].missing, 'tg:404')
  assert.equal(chainWith(find, start, 0).length, 1)
})

test('recent: oldest first, the last n, with session, text and time filters', () => {
  const now = at(2026, 12, 8, 12, 0)
  const lines = [
    inLine(now - 3 * 3600_000, 1, 'Old skill note', { target: { type: 'session', name: 'proj' } }),
    inLine(now - 90 * 60_000, 2, 'skill in another session', { target: { type: 'session', name: 'other' } }),
    outLine(now - 60 * 60_000, 3, 'Reply about the skill', { target: { type: 'session', name: 'proj' } }),
    inLine(now - 10 * 60_000, 4, 'unrelated', { target: { type: 'session', name: 'proj' } }),
  ]
  const base = { n: 20, session: null, grep: null, sinceMs: null }
  assert.deepEqual(recentLines(lines, base, now).map((l) => l.tg_message_id), ['tg:1', 'tg:2', 'tg:3', 'tg:4'])
  assert.deepEqual(recentLines(lines, { ...base, n: 2 }, now).map((l) => l.tg_message_id), ['tg:3', 'tg:4'])
  assert.deepEqual(recentLines(lines, { ...base, session: 'proj' }, now).map((l) => l.tg_message_id), ['tg:1', 'tg:3', 'tg:4'])
  assert.deepEqual(recentLines(lines, { ...base, grep: 'SKILL' }, now).map((l) => l.tg_message_id), ['tg:1', 'tg:2', 'tg:3'])
  assert.deepEqual(recentLines(lines, { ...base, sinceMs: 2 * 3600_000 }, now).map((l) => l.tg_message_id), ['tg:2', 'tg:3', 'tg:4'])
})

test('text cut: 500 characters unless full; the header shows direction, target, id and reply_to', () => {
  const long = 'x'.repeat(CHAT_CUT_CHARS + 10)
  assert.equal(cutText(long, false), 'x'.repeat(CHAT_CUT_CHARS) + '…')
  assert.equal(cutText(long, true), long)
  assert.equal(cutText('short', false), 'short')
  const l = inLine(at(2026, 12, 7, 14, 3), 7097, 'Also can we add skill', { target: { type: 'session', name: 'proj' }, reply_to: tgMsg(7068) })
  assert.equal(headerLine(l), '2026-12-07 14:03:00 in session proj (text) #7097 reply_to #7068')
})

test('reply_to round-trips through the log line; an old line without it reads as null', () => {
  const line = inLine(at(2026, 12, 7, 9, 0), 7, 'replying', { reply_to: tgMsg(6) })
  const [back] = parseJsonl(jsonlLine(line))
  assert.equal(back.reply_to, 'tg:6')
  const [old] = parseJsonl('{"ts":"2026-11-01T09:00:00.000Z","dir":"in","kind":"text","text":"hi","tg_message_id":5}\n')
  assert.equal(old.reply_to, null)
})

test('meta: an inbound message that replies gets reply_to in the same form as message_id', async () => {
  const router = { ownerId: tgUser(42), ownerAlias: null, chatApp: 'telegram' } as unknown as Router
  const base: Inbound = {
    kind: 'text', messageId: tgMsg(7097), text: 'Also can we add skill', replyToId: tgMsg(7068), replyToText: null, replyQuoted: false, forwarded: false,
    from: 'indicozy', fromId: tgUser(42), chat: { kind: 'dm', id: tgChat(42), thread: tgThread(1) },
  } as Inbound
  const replied = await prepare(router, base, 'Also can we add skill')
  assert.ok(replied)
  assert.equal(replied.meta.reply_to, '7068')
  assert.equal(replied.meta.message_id, '7097')
  const plain = await prepare(router, { ...base, replyToId: null }, 'hi')
  assert.ok(plain)
  assert.equal('reply_to' in plain.meta, false)
})
