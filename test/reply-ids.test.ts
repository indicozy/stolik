// Reply ids and the short quote of a session's own message: the reply tool returns the chat numbers it sent (wireNum),
// and a reply to one of the session's own messages, in the same context (contextStamp), is quoted short (withReplyQuote).
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { SHORT_QUOTE_MAX, wireNum, withReplyQuote } from '../src/router/deliver.ts'

const PROJ = '/home/test/proj'
const SID = 'sess-a'

function register(h: ReturnType<typeof harness>, pid: number): FakeConn {
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd: PROJ })
  return conn
}

function hook(h: ReturnType<typeof harness>, conn: FakeConn, pid: number, event: string): void {
  h.agent.receive(conn, { t: 'hook', event, claudePid: pid, cwd: PROJ, payload: { session_id: SID } })
}

async function reply(h: ReturnType<typeof harness>, conn: FakeConn, reqId: string, text: string): Promise<any> {
  h.agent.receive(conn, { t: 'reply', reqId, text, kind: 'response' })
  await flush()
  return conn.sent.find((m) => m.t === 'reply_result' && m.reqId === reqId)
}

test('reply returns the wire numbers of the messages it sent, one per chunk', async () => {
  const h = harness()
  await h.router.start()
  const conn = register(h, 4242)
  await flush()
  const r = await reply(h, conn, 'r1', 'a'.repeat(9000))
  assert.equal(r.ok, true)
  assert.equal(r.delivered, true)
  const ids = h.chat.sent.map((s) => wireNum(s.id))
  assert.ok(ids.length >= 3, `chunks ${ids.length}`)
  assert.deepEqual(r.messageIds, ids)
})

test('reply to own message in the same context: short quote; after SessionStart (compact or clear): full quote', async () => {
  const h = harness()
  await h.router.start()
  const conn = register(h, 4242)
  await flush()
  hook(h, conn, 4242, 'SessionStart')
  await flush()
  const long = `[proj] ${'x'.repeat(120)}`
  const r = await reply(h, conn, 'r1', long)
  const sentId = h.chat.sent.at(-1)!.id
  assert.deepEqual(r.messageIds, [wireNum(sentId)])

  // Same context: the owner replies to the message; the session gets the short quote.
  await h.chat.inbound(textFrom('next', { messageId: tgMsg(900), replyToId: sentId, replyToText: long }))
  await flush()
  const short = h.agent.sent.at(-1)!.content as string
  assert.equal(short.split('\n')[0], `[reply to #${wireNum(sentId)} (your message): "${'x'.repeat(SHORT_QUOTE_MAX)}…"]`)

  // A compact or clear bumps the epoch: the same old message now gets the full quote.
  hook(h, conn, 4242, 'SessionStart')
  await flush()
  await h.chat.inbound(textFrom('again', { messageId: tgMsg(901), replyToId: sentId, replyToText: long }))
  await flush()
  const full = h.agent.sent.at(-1)!.content as string
  assert.equal(full.split('\n')[0], `[reply to #${wireNum(sentId)}: "${long}"]`)
})

test('withReplyQuote: own short quote strips the name prefix, cuts at 80 with an ellipsis only when cut', () => {
  const own = { name: 'proj' }
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: `[proj] ${'a'.repeat(SHORT_QUOTE_MAX)}` })
  assert.equal(withReplyQuote(m, 'ok', [], own), `[reply to #5 (your message): "${'a'.repeat(SHORT_QUOTE_MAX)}"]\nok`)
  const cut = textFrom('ok', { replyToId: tgMsg(5), replyToText: `[proj] ${'a'.repeat(SHORT_QUOTE_MAX + 1)}` })
  assert.equal(withReplyQuote(cut, 'ok', [], own), `[reply to #5 (your message): "${'a'.repeat(SHORT_QUOTE_MAX)}…"]\nok`)
})

test('withReplyQuote: a partial quote, or no own session, keeps the full quote', () => {
  const own = { name: 'proj' }
  const partial = textFrom('ok', { replyToId: tgMsg(5), replyToText: 'zod', replyQuoted: true })
  assert.equal(withReplyQuote(partial, 'ok', [], own), '[reply to #5, quoting: "zod"]\nok')
  const full = textFrom('ok', { replyToId: tgMsg(5), replyToText: '[proj] Use zod here' })
  assert.equal(withReplyQuote(full, 'ok'), '[reply to #5: "[proj] Use zod here"]\nok')
})
