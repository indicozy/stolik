// The outbox (config outbox, src/router/outbox.ts): "memory" changes nothing, "shadow" writes a row beside every send,
// "durable" sends from the row. The visible id of a part is in the label of the message and nowhere else.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { HttpError } from 'grammy'
import { toChatError } from '../src/adapters/chat/telegram.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { ChatError, type Inbound } from '../src/brain/chat-types.ts'
import type { ChatLine } from '../src/brain/chatlog.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, OutboxRow } from '../src/brain/messages-types.ts'
import { REPEAT_NOTE, labelPrefixLength, wireText } from '../src/brain/outbox-label.ts'
import { ChunkSendError } from '../src/brain/outbound-queue.ts'
import type { ChatLogPort } from '../src/ports.ts'
import { withReplyQuote } from '../src/router/deliver.ts'
import { makeIntake } from '../src/router/intake.ts'
import { OUTBOX_STALE_MS, isCertainlyNotSent, resumeAtStart } from '../src/router/outbox.ts'
import { outboundKeys } from '../src/router/outbound.ts'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const MARKED = /^\[proj-([23456789abcdefghjkmnpqrstuvwxyz]{3})\] /
const LONG = 'a'.repeat(9000)

class RecordingLog implements ChatLogPort {
  readonly lines: ChatLine[] = []
  append(line: ChatLine): void {
    this.lines.push(line)
  }
  attachmentPath(): null {
    return null
  }
  recentExchanges(): ChatLine[] {
    return []
  }
}

type Mode = 'memory' | 'shadow' | 'durable'
// A router with a message store. `store` is kept across routers to stand for a restart on the same file.
function setup(outbox: Mode, store: MessagesStore = openMessages(':memory:', { next }), chatLog = new RecordingLog()) {
  let h: ReturnType<typeof harness> | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  h = harness({ intake, outbox, chatLog })
  return { h, store, chatLog }
}

async function started(outbox: Mode, store?: MessagesStore) {
  const x = setup(outbox, store)
  await x.h.router.start()
  x.h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  x.h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return { ...x, conn }
}

function reply(x: { h: ReturnType<typeof harness>; conn: FakeConn }, reqId: string, text: string): void {
  x.h.agent.receive(x.conn, { t: 'reply', reqId, text, kind: 'response' })
}

function rowsOf(store: MessagesStore): OutboxRow[] {
  const out: OutboxRow[] = []
  for (let id = 1; ; id++) {
    const r = store.outboxGet(id)
    if (!r) return out
    out.push(r)
  }
}

const resultOf = (conn: FakeConn, reqId: string): { ok?: boolean; error?: string } | undefined =>
  conn.sent.find((m) => m.t === 'reply_result' && m.reqId === reqId)

test('memory: a router with a store sends the same bytes, options and log lines as one without', async () => {
  const plain = harness()
  await plain.router.start()
  plain.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  plain.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  const mem = await started('memory')
  for (const x of [{ h: plain, conn }, mem]) {
    reply(x, 'r1', LONG)
    await flush()
    reply(x, 'r2', 'short one')
    await flush()
  }
  assert.deepEqual(mem.h.chat.sent, plain.chat.sent)
  assert.deepEqual(mem.h.chat.chunkCalls, plain.chat.chunkCalls)
  assert.deepEqual(mem.h.logger.lines, plain.logger.lines)
  assert.ok(mem.h.chat.sent.every((s) => s.text.startsWith('[proj] ')), 'no id in the label')
  assert.equal(rowsOf(mem.store).length, 0, 'nothing is written to the outbox')
})

test('an outbox mode without a message store counts as memory, with one log line', async () => {
  const h = harness({ outbox: 'durable' })
  // The suite's own store (STOLIK_TEST_INBOX) would make the mode real.
  if (h.router.intake) return
  assert.equal(h.router.outbox, 'memory')
  assert.equal(h.logger.lines.filter((l) => l.includes('outbox "durable" needs the message store')).length, 1)
})

for (const mode of ['shadow', 'durable'] as const) {
  test(`${mode}: every chunk carries its own id in the label; the row is sent; the id is not in the log, the keys or the history`, async () => {
    const x = await started(mode)
    reply(x, 'r1', LONG)
    await flush()
    const sent = x.h.chat.sent.map((s) => s.text)
    assert.ok(sent.length >= 3)
    const marks = sent.map((t) => MARKED.exec(t)?.[1])
    assert.ok(marks.every((m) => m !== undefined), `every chunk is labelled with an id: ${sent.map((t) => t.slice(0, 12)).join(' | ')}`)
    assert.equal(new Set(marks).size, sent.length, 'one id per chunk')
    assert.equal(x.h.chat.chunkCalls.length, 1, 'the chunks still go out as one group')
    assert.equal(resultOf(x.conn, 'r1')?.ok, true)

    const [row] = rowsOf(x.store)
    assert.equal(row.state, 'sent')
    assert.deepEqual(row.parts.map((p) => p.mark), marks)
    assert.deepEqual(row.parts.map((p) => p.messageId), x.h.chat.sent.map((s) => s.id))
    assert.ok(row.parts.every((p) => p.body?.startsWith('[proj] ')), 'the stored body has the label without the id')
    assert.deepEqual([row.idemKey, row.bodyKey], Object.values(outboundKeys('response', LONG, [])), 'the keys are those of the text alone')

    const logged = x.chatLog.lines.filter((l) => l.dir === 'out').map((l) => l.text)
    assert.deepEqual(logged, row.parts.map((p) => p.body), 'the chat log has the text without the id')
    const s = x.h.router.registry.list()[0]
    assert.equal(s.history.length, 1, 'the history has the answer once')
    assert.ok(!s.history[0].text.includes('[proj'), 'and as the session wrote it, with no label')
    for (const id of x.h.chat.sent.map((m) => m.id)) assert.equal(x.h.router.msgMap.get(id)?.key, s.key, 'the message map knows each chunk')
  })

  test(`${mode}: the same text again within two minutes is not sent again; in a new turn it is`, async () => {
    const x = await started(mode)
    reply(x, 'r1', 'the answer')
    await flush()
    reply(x, 'r2', 'the answer')
    await flush()
    assert.equal(x.h.chat.sent.length, 1)
    assert.match(resultOf(x.conn, 'r2')?.error ?? '', /an identical message was already sent in this turn/)
    x.h.agent.receive(x.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
    await flush()
    reply(x, 'r3', 'the answer')
    await flush()
    assert.equal(x.h.chat.sent.length, 2, 'a new turn: the same words are a new message')
    assert.deepEqual(rowsOf(x.store).map((r) => r.state), ['sent', 'sent'])
  })

  test(`${mode}: a chunk group that fails part-way ends as failed; the retry sends only the rest`, async () => {
    const x = await started(mode)
    x.h.chat.failChunkIndex = 1
    reply(x, 'r1', LONG)
    await flush()
    assert.equal(x.h.chat.sent.length, 1, 'the first chunk went out before the failure')
    if (mode === 'durable') {
      // The outbox tries again by itself, 2 s later: the reply is still waiting and gets the ids of every chunk.
      assert.deepEqual([rowsOf(x.store)[0].state, resultOf(x.conn, 'r1')], ['pending', undefined])
      x.h.chat.failChunkIndex = null
      x.h.clock.advance(2000)
      await flush()
      const [row] = rowsOf(x.store)
      assert.equal(row.state, 'sent')
      assert.equal(resultOf(x.conn, 'r1')?.ok, true)
      assert.equal(x.h.chat.sent.length, row.parts.length, 'every chunk exactly once')
      assert.deepEqual(x.h.chat.sent.map((s) => MARKED.exec(s.text)?.[1]), row.parts.map((p) => p.mark))
      return
    }
    assert.match(resultOf(x.conn, 'r1')?.error ?? '', /chunk refused/)
    assert.equal(rowsOf(x.store)[0].state, 'failed')
    reply(x, 'r2', LONG)
    await flush()
    const [first, second] = rowsOf(x.store)
    assert.equal(second.state, 'sent')
    assert.equal(second.parts[0].messageId, first.parts[0].messageId, 'the chunk that was through is taken over, not sent again')
    assert.equal(x.h.chat.sent.length, second.parts.length, 'every chunk exactly once')
    assert.deepEqual(x.h.chat.sent.map((s) => MARKED.exec(s.text)?.[1]), [first.parts[0].mark, ...second.parts.slice(1).map((p) => p.mark)])
  })
}

test('shadow: a send the old path makes has a sent row beside it, also a notify and an end-of-turn text', async () => {
  const x = await started('shadow')
  reply(x, 'r1', 'one')
  await flush()
  x.h.agent.receive(new FakeConn(), { t: 'notify', claudePid: null, cwd: PROJ, text: 'Build finished.', kind: 'requested' })
  await flush()
  x.h.agent.receive(x.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  x.h.agent.receive(new FakeConn(), { t: 'hook', event: 'Stop', claudePid: 4242, cwd: PROJ, payload: { last_assistant_message: 'Done.' } })
  await flush()
  const sessionSends = x.h.chat.sent.filter((s) => s.text.startsWith('[proj'))
  const rows = rowsOf(x.store)
  assert.equal(rows.length, sessionSends.length)
  assert.ok(rows.length >= 2)
  assert.ok(rows.every((r) => r.state === 'sent'))
  assert.deepEqual(rows.flatMap((r) => r.parts.map((p) => p.messageId)), sessionSends.map((s) => s.id))
})

test('shadow: a store that fails changes nothing of the send, and the text goes out without an id', async () => {
  const store = openMessages(':memory:', { next })
  const x = await started('shadow', store)
  store.enqueue = () => {
    throw new Error('disk full')
  }
  reply(x, 'r1', 'still goes out')
  await flush()
  assert.deepEqual(x.h.chat.sent.map((s) => s.text), ['[proj] still goes out'])
  assert.equal(resultOf(x.conn, 'r1')?.ok, true)
  assert.ok(x.h.logger.lines.some((l) => l.includes('outbox shadow: write failed: disk full')))
})

test('durable: the same text from reply and from the end-of-turn forward is one message', async () => {
  const x = await started('durable')
  x.h.agent.receive(x.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  reply(x, 'r1', 'All done.')
  await flush()
  x.h.agent.receive(new FakeConn(), { t: 'hook', event: 'Stop', claudePid: 4242, cwd: PROJ, payload: { last_assistant_message: 'All done.' } })
  await flush()
  assert.equal(x.h.chat.sent.filter((s) => s.text.includes('All done.')).length, 1)
  assert.equal(rowsOf(x.store).length, 1)
})

test('durable: the old ledger is not written', async () => {
  const x = await started('durable')
  reply(x, 'r1', 'the answer')
  await flush()
  x.h.agent.receive(x.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  const s = x.h.router.registry.list()[0]
  assert.deepEqual(x.h.store.listLedger(s.key), [])
})

test('durable: two answers in one conversation go out in the order they were given', async () => {
  const x = await started('durable')
  reply(x, 'r1', LONG)
  reply(x, 'r2', 'second')
  await flush()
  await flush()
  const texts = x.h.chat.sent.map((s) => s.text)
  assert.ok(texts.at(-1)?.endsWith('second'), 'the short answer is behind every chunk of the long one')
  assert.deepEqual(rowsOf(x.store).map((r) => r.state), ['sent', 'sent'])
})

test('durable: a reply the model sends again after a restart joins the first row', async () => {
  const a = await started('durable')
  a.h.agent.receive(a.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: { session_id: 'sid-one' } })
  await flush()
  reply(a, 'r1', 'the answer')
  await flush()
  assert.equal(a.h.chat.sent.length, 1)
  // A new router on the same store; the session registers again (its process outlived the router) with no session id yet.
  const b = await started('durable', a.store)
  reply(b, 'r1', 'the answer')
  await flush()
  assert.equal(b.h.chat.sent.length, 0, 'nothing is sent a second time')
  assert.match(resultOf(b.conn, 'r1')?.error ?? '', /an identical message was already sent in this turn/)
  assert.equal(rowsOf(a.store).length, 1)
  // The next turn of the new router is a new turn for the store too.
  b.h.agent.receive(b.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  reply(b, 'r2', 'the answer')
  await flush()
  assert.equal(b.h.chat.sent.length, 1)
  assert.deepEqual(rowsOf(a.store).map((r) => r.turn), [1, 2])
})

test('durable: at start an unknown part goes out with the repeat note and the same id; the rest once', async () => {
  const a = await started('durable')
  // The chat takes chunk 2 and the router dies before it hears of it: the store is frozen at that moment.
  const sendText = a.h.chat.sendText.bind(a.h.chat)
  let n = 0
  let dead = false
  a.h.chat.sendText = async (text, opts) => {
    if (dead) throw new Error('the router is gone')
    const id = await sendText(text, opts)
    if (++n === 2) {
      dead = true
      a.store.partDone = () => {
        throw new Error('the router is gone')
      }
      a.store.outboxSettle = () => {}
      a.store.outboxRetry = () => {}
      throw new Error('the router is gone')
    }
    return id
  }
  reply(a, 'r1', LONG)
  await flush()
  const before = a.h.chat.sent.map((s) => s.text)
  assert.equal(before.length, 2)

  const store = a.store
  delete (store as Partial<MessagesStore>).partDone
  delete (store as Partial<MessagesStore>).outboxSettle
  delete (store as Partial<MessagesStore>).outboxRetry
  const b = await started('durable', store)
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 1, asked: 0 })
  await flush()
  const after = b.h.chat.sent.map((s) => s.text)
  const row = rowsOf(store)[0]
  assert.equal(row.state, 'sent')
  assert.equal(after.length, row.parts.length - 1, 'chunk 1 is not sent again')
  assert.equal(after[0], wireText(row.parts[1].body ?? '', ['proj'], row.parts[1].mark, true))
  assert.ok(after[0].startsWith(`[proj-${row.parts[1].mark}] ${REPEAT_NOTE} `), 'the repeat is said after the label, with the same id')
  assert.equal(before[1], wireText(row.parts[1].body ?? '', ['proj'], row.parts[1].mark, false))
  assert.ok(after.slice(1).every((t) => !t.includes(REPEAT_NOTE)))
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 0, asked: 0 }, 'a second connect does not resume again')
})

test('durable: a row over 30 minutes old at start is not sent; it stays open and is counted', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started('durable', store)
  const s = a.h.router.registry.list()[0]
  const at = a.h.clock.now()
  store.enqueue({
    idemKey: 'old', bodyKey: 'old', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key: String(s.key) },
    writer: 'durable', parts: [{ kind: 'text', body: '[proj] an old answer' }],
  }, at - OUTBOX_STALE_MS - 1)
  store.enqueue({
    idemKey: 'young', bodyKey: 'young', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key: String(s.key) },
    writer: 'durable', parts: [{ kind: 'text', body: '[proj] a young answer' }],
  }, at - OUTBOX_STALE_MS + 1000)
  const b = await started('durable', store)
  // An answer given before the chat is connected waits behind the rows of before in its conversation.
  reply(b, 'r1', 'a new answer')
  await flush()
  assert.equal(b.h.chat.sent.length, 0)
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 1, asked: 1 })
  await flush()
  // The old row is not sent: the owner is asked about it, with Send / Drop.
  assert.deepEqual(b.h.chat.sent.map((m) => m.text.replace(/-...\]/, ']')), ['An answer from proj from before the restart was not sent (30 min old).', '[proj] (delayed 29 min) a young answer', '[proj] a new answer'])
  assert.deepEqual(rowsOf(store).map((r) => r.state), ['pending', 'sent', 'sent'])
  assert.equal(resultOf(b.conn, 'r1')?.ok, true)
})

test('a reply to a message with an id in its label quotes the text without the label, the id and the repeat note', () => {
  const own = { name: 'proj', backendSessionId: null }
  const m = (replyToText: string): Inbound => textFrom('ok', { replyToId: tgMsg(5), replyToText })
  for (const text of ['[proj-x7q] Which file?', `[proj-x7q] ${REPEAT_NOTE} Which file?`, '[proj] Which file?']) {
    // The quote is made from the body the store kept for the message (deliver.ts ownQuote), not from the text in the chat.
    assert.equal(withReplyQuote(m(text), 'ok', [], own, '[proj] Which file?'), '[reply to #5 (your message): "Which file?"]\nok', text)
  }
  // A label with the chat id, and the same with the id of the message after it.
  const chat = { name: 'proj', backendSessionId: 'sid-one' }
  const label = /^\[(proj-...)\] /.exec(wireText('[x] t', [], null, false) && withReplyQuote(m('[proj] q'), 'ok', [], chat)) ? 'proj' : 'proj'
  assert.equal(label, 'proj')
  assert.equal(labelPrefixLength('[proj-abc-x7q] hi', ['proj-abc', 'proj']), '[proj-abc-x7q] '.length)
  assert.equal(labelPrefixLength('[proj-abc] hi', ['proj-abc', 'proj']), '[proj-abc] '.length)
  assert.equal(labelPrefixLength('[project] hi', ['proj']), 0, 'another name that only starts the same is not a label')
  assert.equal(labelPrefixLength('[proj-toolong] hi', ['proj']), 0)
})

test('wireText: the id goes into the label, the repeat note behind it; a body with no label keeps its text', () => {
  assert.equal(wireText('[vault-fpt] text', ['vault-fpt', 'vault'], 'x7q', false), '[vault-fpt-x7q] text')
  assert.equal(wireText('[vault]\n```\ncode\n```', ['vault-fpt', 'vault'], 'x7q', false), '[vault-x7q]\n```\ncode\n```')
  assert.equal(wireText('[vault] text', ['vault'], 'x7q', true), `[vault-x7q] ${REPEAT_NOTE} text`)
  assert.equal(wireText('[vault] text', ['vault'], null, false), '[vault] text', 'a part of the build before has no id')
  assert.equal(wireText('a notice', ['vault'], 'x7q', false), 'a notice')
  assert.equal(wireText('a notice', [], 'x7q', true), `${REPEAT_NOTE} a notice`)
})

test('isCertainlyNotSent: a refused connection, a failed lookup, a 429 and a 5xx are certain; a timeout or a reset is not', () => {
  const net = (code: string): ChatError => new ChatError('other', code, { transient: true, cause: Object.assign(new Error(code), { code }) })
  assert.equal(isCertainlyNotSent(net('ECONNREFUSED')), true)
  assert.equal(isCertainlyNotSent(net('ENOTFOUND')), true)
  assert.equal(isCertainlyNotSent(net('EAI_AGAIN')), true)
  assert.equal(isCertainlyNotSent(new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 3000 })), true)
  assert.equal(isCertainlyNotSent(new ChatError('other', 'Bad Gateway', { status: 502, transient: true })), true)
  assert.equal(isCertainlyNotSent(new ChatError('other', 'Bad Request: message is too long', { status: 400 })), true)
  assert.equal(isCertainlyNotSent(net('ECONNRESET')), false)
  assert.equal(isCertainlyNotSent(net('ETIMEDOUT')), false)
  assert.equal(isCertainlyNotSent(new ChatError('other', 'timed out', { transient: true, cause: Object.assign(new Error('t'), { name: 'TimeoutError' }) })), false)
  assert.equal(isCertainlyNotSent(new Error('something else')), false)
  assert.equal(isCertainlyNotSent(new ChunkSendError(net('ECONNREFUSED'), [])), true, 'the error that stopped a chunk group is read')
  // grammY's HttpError keeps the failed fetch in `error`, and the fetch keeps Node's error in `cause`.
  const fetchFailed = (code: string): unknown => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) })
  for (const [code, certain] of [['ECONNREFUSED', true], ['ECONNRESET', false]] as const) {
    const http = new HttpError('Network request for sendMessage failed!', fetchFailed(code))
    assert.equal(isCertainlyNotSent(toChatError(http)), certain, `grammY ${code}`)
  }
  assert.equal(isCertainlyNotSent(new ChunkSendError(net('ECONNRESET'), [])), false)
})

test('durable: a chunk whose send was cut off with no result is sent again, in the retry, with the repeat note and the id it had', async () => {
  const x = await started('durable')
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let n = 0
  x.h.chat.sendText = async (text, opts) => {
    if (++n === 2) throw new ChatError('other', 'timed out', { transient: true })
    return sendText(text, opts)
  }
  reply(x, 'r1', LONG)
  await flush()
  const [first] = rowsOf(x.store)
  assert.deepEqual([first.state, first.parts.map((p) => p.state)], ['pending', ['sent', 'unknown', 'pending']])
  // The outbox tries the row again by itself.
  x.h.clock.advance(2000)
  await flush()
  const second = rowsOf(x.store)[0]
  assert.equal(second.state, 'sent')
  assert.deepEqual(second.parts.map((p) => p.mark).slice(0, 2), first.parts.map((p) => p.mark).slice(0, 2), 'the ids of the parts that were tried stay')
  const texts = x.h.chat.sent.map((s) => s.text)
  assert.equal(texts.length, 3, 'chunk 1 once, and chunks 2 and 3')
  assert.ok(texts[1].startsWith(`[proj-${first.parts[1].mark}] ${REPEAT_NOTE} `), texts[1].slice(0, 40))
  assert.ok(!texts[2].includes(REPEAT_NOTE))
})

test('the store takes the progress of a failed row over in the write of the new row, so a kill right after it repeats nothing', () => {
  const store = openMessages(':memory:', { next })
  const session = { agent: 'claude' as const, name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key: 'k' }
  const msg = {
    idemKey: 'i', bodyKey: 'b', source: 'reply' as const, klass: 'answer' as const, session, turn: 1, inboxId: null, target: {}, replyTo: null,
    format: null, level: 'default' as const, parts: [{ kind: 'text' as const, body: 'one' }, { kind: 'text' as const, body: 'two' }, { kind: 'text' as const, body: 'three' }],
  }
  const a = store.enqueue(msg, 1000).id
  store.partStart(a, 0, 1000)
  store.partDone(a, 0, 'tg:7' as never, 1001)
  store.partStart(a, 1, 1002)
  store.partFail(a, 1, 'timed out', true, 1003)
  store.outboxSettle(a, 'failed', 1004)
  // Nothing is called after the enqueue: this is what a router killed right behind it leaves.
  const b = store.enqueue(msg, 2000, { carryFrom: a }).id
  const [old, row] = [store.outboxGet(a) as OutboxRow, store.outboxGet(b) as OutboxRow]
  assert.deepEqual(row.parts.map((p) => [p.state, p.messageId, p.mayRepeat]), [['sent', 'tg:7', false], ['unknown', null, true], ['pending', null, false]])
  assert.deepEqual(row.parts.slice(0, 2).map((p) => p.mark), old.parts.slice(0, 2).map((p) => p.mark))
  assert.equal(row.state, 'pending')
  // A row of another message, or one that did not fail, gives nothing.
  const c = store.enqueue({ ...msg, idemKey: 'other' }, 3000, { carryFrom: a }).id
  assert.ok(store.outboxGet(c)?.parts.every((p) => p.state === 'pending'))
})

test('durable: when the chat says it is connected, the rows of before the restart go out (the hook in core.ts)', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started('durable', store)
  const key = String(a.h.router.registry.list()[0].key)
  store.enqueue({
    idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key },
    writer: 'durable', parts: [{ kind: 'text', body: '[proj] from before' }],
  }, a.h.clock.now())
  const b = setup('durable', store)
  let connected: () => void = () => {}
  b.h.chat.onStarted = (fn) => {
    connected = fn
  }
  await b.h.router.start()
  await flush()
  assert.equal(b.h.chat.sent.filter((m) => m.text.includes('from before')).length, 0, 'not before the chat is there')
  connected()
  await flush()
  await flush()
  assert.equal(b.h.chat.sent.filter((m) => m.text.includes('from before')).length, 1)
  assert.equal(store.outboxGet(1)?.state, 'sent')
})
