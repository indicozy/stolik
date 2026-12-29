// The outbox tries again (config outbox "durable"): a chat that is down gets the answer afterwards, once; after 30 minutes
// the owner is asked instead; the session is told `queued`; a notice the owner must see is tried again too.
import './helpers/isolate.ts'
import { after, test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { QUEUED_TEXT, replyResultText } from '../src/adapters/channel/protocol.ts'
import { ChatError, type MessageId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox } from '../src/brain/messages-types.ts'
import { ChunkSendError } from '../src/brain/outbound-queue.ts'
import { onTurnEnded } from '../src/router/handlers/socket.ts'
import { stripStaleKeyboards } from '../src/router/handlers/timers.ts'
import { makeIntake } from '../src/router/intake.ts'
import { OUTBOX_GIVE_UP_MS, OUTBOX_RETRY_MS, REPLY_WAIT_MS, resumeAtStart } from '../src/router/outbox.ts'
import { sayMustSee, say } from '../src/router/send.ts'
import { FakeConn, HOME, OWNER, flush, harness } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const bare = (t: string): string => t.replace(/-...\]/, ']')

type H = ReturnType<typeof harness>
// The chat as the tests break it: `down` refuses every send as a connection that was never made (certainly not sent);
// `error` is thrown once instead.
type Net = { down: boolean; error: unknown; tries: number }

function setup(store: MessagesStore, outbox: 'memory' | 'durable' = 'durable') {
  let h: H | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  h = harness({ intake, outbox })
  h.platform.dirs.add(PROJ)
  const net: Net = { down: false, error: null, tries: 0 }
  const chat = h.chat
  const guard = (): void => {
    net.tries++
    if (net.error) {
      const e = net.error
      net.error = null
      throw e
    }
    if (net.down) throw Object.assign(new Error('connect ECONNREFUSED 149.154.167.220:443'), { code: 'ECONNREFUSED' })
  }
  const sendText = chat.sendText.bind(chat)
  chat.sendText = async (text, opts) => {
    guard()
    return sendText(text, opts)
  }
  return { h, net }
}

async function started(store: MessagesStore = openMessages(':memory:', { next }), outbox: 'memory' | 'durable' = 'durable') {
  const x = setup(store, outbox)
  await x.h.router.start()
  const conn = new FakeConn()
  x.h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return { ...x, store, conn }
}

// Lets the router's clock run, with its work done between the steps.
async function pass(h: H, ms: number, step = 1000): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    h.clock.advance(Math.min(step, left))
    await flush()
  }
}

type Result = { t: string; reqId?: string; ok?: boolean; delivered?: boolean; error?: string; messageIds?: string[]; queued?: boolean }
const resultOf = (conn: FakeConn, reqId: string): Result | undefined => (conn.sent as Result[]).find((m) => m.t === 'reply_result' && m.reqId === reqId)
const answers = (h: H): string[] => h.chat.sent.map((m) => m.text).filter((t) => t.startsWith('[proj'))

test('the chat is down for two minutes: the answer arrives afterwards, once, and says it is late', async () => {
  const x = await started()
  x.net.down = true
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(x.h, REPLY_WAIT_MS - 1000)
  assert.equal(resultOf(x.conn, 'r1'), undefined, 'the reply still waits')
  await pass(x.h, 1000)
  assert.deepEqual(resultOf(x.conn, 'r1'), { t: 'reply_result', reqId: 'r1', ok: true, delivered: true, queued: true })
  await pass(x.h, 100_000)
  assert.deepEqual(answers(x.h), [])
  // The tries came 2 s, 5 s, 15 s, 30 s and 60 s after each other, and no faster.
  assert.equal(x.net.tries, 6)
  x.net.down = false
  await pass(x.h, 60_000)
  assert.deepEqual(answers(x.h).map(bare), ['[proj] (delayed 2 min) the answer'])
  assert.deepEqual([x.store.outboxGet(1)?.state, x.store.outboxGet(1)?.attempts], ['sent', 6])
  await pass(x.h, 300_000)
  assert.equal(answers(x.h).length, 1, 'once')
})

test('the result of `reply` for the session: queued is said in words; a channel from before reads it as sent', () => {
  const queued = { t: 'reply_result' as const, reqId: 'r', ok: true, delivered: true, queued: true }
  assert.deepEqual(replyResultText(queued), { text: QUEUED_TEXT, isError: false })
  assert.equal(QUEUED_TEXT, 'queued: the chat is not reachable now; it will be sent by itself. Do not send it again.')
  // The channel of before knows ok and delivered only: with no message ids it says "sent", which is no error.
  assert.deepEqual([queued.ok, queued.delivered], [true, true])
  assert.deepEqual(replyResultText({ t: 'reply_result', reqId: 'r', ok: true, delivered: true, messageIds: ['7'] }), { text: 'sent #7', isError: false })
})

test('the chat is down for 31 minutes: the row fails, and when the chat is back the owner gets Try again / Drop; Try again sends once', async () => {
  const x = await started()
  x.net.down = true
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(x.h, OUTBOX_GIVE_UP_MS + 60_000, 5000)
  assert.equal(x.store.outboxGet(1)?.state, 'failed')
  assert.deepEqual(x.h.chat.sent, [], 'nothing could be shown yet')
  x.net.down = false
  await pass(x.h, 61_000, 5000)
  const notice = x.h.chat.sent.at(-1)
  assert.match(notice?.text ?? '', /^An answer from proj could not be sent: .*ECONNREFUSED.*\.$/)
  const rows = notice?.opts?.rows ?? []
  assert.deepEqual(rows[0]?.map((b) => b.text), ['Try again', 'Drop'])
  assert.match(rows[0]?.[0]?.data ?? '', /^ob:[0-9a-f]{12}:t$/)
  await pass(x.h, 300_000, 5000)
  assert.equal(x.h.chat.sent.length, 1, 'asked once')
  await x.h.chat.callback({ pressId: 'p1', from: OWNER, data: rows[0]?.[0]?.data ?? '', message: notice?.id as MessageId })
  await flush()
  assert.equal(answers(x.h).length, 1)
  // The new row is of now: the owner has just asked for it, so it carries no note of a delay.
  assert.equal(bare(answers(x.h)[0]), "[proj] the answer")
  // A second tap is not taken.
  await x.h.chat.callback({ pressId: 'p2', from: OWNER, data: rows[0]?.[0]?.data ?? '', message: notice?.id as MessageId })
  await flush()
  assert.equal(answers(x.h).length, 1)
  assert.equal(x.h.chat.answers.at(-1)?.text, 'Already handled.')
  assert.match(x.h.chat.rowEdits.at(-1)?.text ?? '', /→ Sending$/)
})

test('Drop ends it; a stranger and a locked router cannot press', async () => {
  const x = await started()
  x.net.error = new ChatError('other', 'Bad Request: chat not found', { status: 400 })
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  assert.equal(x.store.outboxGet(1)?.state, 'failed', 'a 4xx no retry fixes fails at once')
  assert.equal(x.net.tries, 2, 'one try of the answer, and the notice')
  assert.match(resultOf(x.conn, 'r1')?.error ?? '', /chat not found/)
  const notice = x.h.chat.sent.at(-1)
  const drop = notice?.opts?.rows?.[0]?.[1]?.data ?? ''
  await x.h.chat.callback({ pressId: 'p0', from: 'tg:999', data: drop, message: notice?.id as MessageId })
  assert.equal(x.h.chat.answers.at(-1)?.text, 'Not allowed')
  x.h.router.locked = true
  await x.h.chat.callback({ pressId: 'p1', from: OWNER, data: drop, message: notice?.id as MessageId })
  assert.equal(x.h.chat.answers.at(-1)?.text, 'locked')
  x.h.router.locked = false
  await x.h.chat.callback({ pressId: 'p2', from: OWNER, data: drop, message: notice?.id as MessageId })
  await flush()
  assert.match(x.h.chat.rowEdits.at(-1)?.text ?? '', /→ Dropped$/)
  await pass(x.h, 120_000, 5000)
  assert.deepEqual(answers(x.h), [])
  assert.deepEqual([x.store.outboxGet(1)?.state, x.store.outboxGet(2)], ['failed', null], 'no new row')
})

test('Try again after a restart sends once, with what was through taken over', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  const long = 'a'.repeat(9000)
  let n = 0
  const sendText = a.h.chat.sendText.bind(a.h.chat)
  a.h.chat.sendText = async (text, opts) => {
    if (text.startsWith('[proj') && ++n === 2) throw new ChatError('other', 'Bad Request: message is too long', { status: 400 })
    return sendText(text, opts)
  }
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: long, kind: 'response' })
  await flush()
  assert.equal(store.outboxGet(1)?.state, 'failed')
  assert.equal(answers(a.h).length, 1, 'the first chunk went out')
  const notice = a.h.chat.sent.at(-1)
  const again = notice?.opts?.rows?.[0]?.[0]?.data ?? ''

  const b = await started(store)
  await resumeAtStart(b.h.router)
  await pass(b.h, 5000)
  assert.equal(b.h.chat.sent.length, 0, 'not asked a second time, and nothing sent unasked')
  await b.h.chat.callback({ pressId: 'p1', from: OWNER, data: again, message: notice?.id as MessageId })
  await b.h.chat.callback({ pressId: 'p1', from: OWNER, data: again, message: notice?.id as MessageId })
  await flush()
  const row = store.outboxGet(2)
  assert.equal(row?.state, 'sent')
  assert.equal(answers(b.h).length, (row?.parts.length ?? 0) - 1, 'the rest, once: the first chunk is not sent again')
  assert.equal(row?.parts[0].messageId, store.outboxGet(1)?.parts[0].messageId)
})

test('a 429 waits as long as the chat says', async () => {
  const x = await started()
  x.net.error = new ChatError('rate-limited', 'Too Many Requests: retry after 47', { status: 429, retryAfterMs: 47_000 })
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(x.h, 46_000)
  assert.deepEqual([answers(x.h).length, x.net.tries], [0, 1])
  await pass(x.h, 2_000)
  assert.deepEqual(answers(x.h).map(bare), ['[proj] the answer'])
  assert.ok(!answers(x.h)[0].includes('possible repeat'), 'a 429 is known not to be sent')
})

test('a kill during the wait between two tries: the next router sends the row once, with no note of a repeat', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.net.down = true
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(a.h, 3000)
  assert.deepEqual([store.outboxGet(1)?.state, store.outboxGet(1)?.attempts], ['pending', 2])
  // Nothing is written while a row waits, so a router that is killed now leaves the store as it is: a second router on
  // the same store is that state. The first one is never heard of again.
  a.h.chat.sendText = async () => {
    throw new Error('the router is gone')
  }
  const b = await started(store)
  await resumeAtStart(b.h.router)
  await pass(b.h, 10_000)
  assert.deepEqual(answers(b.h).map(bare), ['[proj] the answer'])
  assert.equal(store.outboxGet(1)?.state, 'sent')
  await pass(b.h, 120_000, 5000)
  assert.equal(answers(b.h).length, 1)
})

test('two conversations: a row that waits holds back the later rows of its own conversation only', async () => {
  const x = await started()
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let blocked = true
  x.h.chat.sendText = async (text, opts) => {
    if (blocked && opts?.dm !== true) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    return sendText(text, opts)
  }
  x.h.chat.group = '-1001' as never
  x.h.router.groupId = '-1001' as never
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'first, to the topic', kind: 'response' })
  await flush()
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r2', text: 'second, to the topic', kind: 'response' })
  await flush()
  await sayMustSee(x.h.router, 'a notice to the private chat', undefined, { dm: true })
  await flush()
  assert.deepEqual(x.h.chat.sent.map((m) => m.text), ['a notice to the private chat'], 'the other conversation went on')
  blocked = false
  await pass(x.h, 6000)
  assert.deepEqual(x.h.chat.sent.map((m) => bare(m.text)).slice(1), ['[proj] first, to the topic', '[proj] second, to the topic'], 'in their order')
})

test('an end-of-turn answer that is queued counts as forwarded: no "stop forward failed", and it goes out later', async () => {
  const x = await started()
  x.net.down = true
  void onTurnEnded(x.h.router, x.h.router.registry.list()[0], { stopHookActive: false, lastMessage: 'Done.', force: true })
  await pass(x.h, REPLY_WAIT_MS + 1000)
  assert.deepEqual(x.h.logger.lines.filter((l) => /stop forward failed/.test(l)), [])
  assert.equal(x.store.outboxGet(1)?.settledAt, null, 'it has a row that is tried again')
  x.net.down = false
  await pass(x.h, 60_000)
  assert.deepEqual(answers(x.h).map(bare), ['[proj] Done.'])
})

test('an end-of-turn answer the store cannot take is still reported as "stop forward failed"', async () => {
  const x = await started()
  x.store.enqueue = () => {
    throw new Error('disk full')
  }
  await onTurnEnded(x.h.router, x.h.router.registry.list()[0], { stopHookActive: false, lastMessage: 'Done.', force: true })
  assert.deepEqual(x.h.logger.lines.filter((l) => /stop forward failed/.test(l)), ['stop forward failed: disk full'])
})

test('a notice the owner must see is tried again; a best-effort one and one with buttons are sent directly', async () => {
  const x = await started()
  x.net.down = true
  void sayMustSee(x.h.router, 'refused: not allowed here')
  void sayMustSee(x.h.router, 'refused: not allowed here')
  await say(x.h.router, 'a status line')
  await say(x.h.router, 'pick one', undefined, {}, [[{ text: 'A', data: 'x' }]], 'default', 'must-see')
  await pass(x.h, 5000)
  // One try of the first notice and its second try 2 s later (the second notice waits behind it), and the two direct ones.
  assert.equal(x.net.tries, 2 + 2, 'the two direct ones were tried once each')
  x.net.down = false
  await pass(x.h, 30_000)
  assert.deepEqual(x.h.chat.sent.map((m) => m.text), ['refused: not allowed here', 'refused: not allowed here'], 'both, though the words are the same')
})

test('with "memory" a must-see notice goes out as every notice does, and is not stored', async () => {
  const x = await started(undefined, 'memory')
  await sayMustSee(x.h.router, 'refused: not allowed here')
  assert.deepEqual(x.h.chat.sent.map((m) => m.text), ['refused: not allowed here'])
  assert.equal(x.store.outboxGet(1), null)
})

test('tg-notify: a queued message is answered as not delivered, with "queued"', async () => {
  const x = await started()
  x.net.down = true
  const conn = new FakeConn()
  x.h.agent.receive(conn, { t: 'notify', claudePid: null, cwd: PROJ, text: 'Build finished.', kind: 'requested' })
  await pass(x.h, REPLY_WAIT_MS + 1000)
  assert.deepEqual(conn.sent, [{ t: 'ok', delivered: false, error: QUEUED_TEXT }])
  x.net.down = false
  await pass(x.h, 60_000)
  assert.deepEqual(answers(x.h).map(bare), ['[proj] Build finished.'], 'the router sends it, once')
})

test('a clean stop leaves an open row for the next start, and counts no try', async () => {
  // The stop closes the store, so this one is a file: the next router opens it again.
  const dir = mkdtempSync(join(tmpdir(), 'stolik-outbox-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  const a = await started(openMessages(join(dir, 'messages.db'), { next }))
  a.net.down = true
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(a.h, 3000)
  const tries = a.net.tries
  await a.h.router.stop()
  await pass(a.h, 120_000, 5000)
  assert.equal(a.net.tries, tries, 'nothing is tried after the stop')
  const store = openMessages(join(dir, 'messages.db'), { next })
  assert.deepEqual([store.outboxGet(1)?.state, store.outboxGet(1)?.settledAt], ['pending', null])
  const b = await started(store)
  await resumeAtStart(b.h.router)
  await pass(b.h, 10_000)
  assert.deepEqual(answers(b.h).map(bare), ['[proj] the answer'])
})

test('the keyboards of live outbox buttons are kept at a start', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.net.error = new ChatError('other', 'Bad Request: chat not found', { status: 400 })
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  const notice = a.h.chat.sent.at(-1)
  assert.ok(notice?.opts?.rows, 'the notice has buttons')
  const b = setup(store)
  b.h.store.writeLiveButtons(JSON.stringify([{ messageId: notice?.id, dm: true }, { messageId: '999', dm: true }]))
  stripStaleKeyboards(b.h.router)
  await flush()
  assert.deepEqual(JSON.parse(b.h.store.readLiveButtons()), [{ messageId: notice?.id, dm: true }])
})

test('an error the chat queue wraps for a chunk group is read through: a 4xx fails at once, a 429 waits', async () => {
  const x = await started()
  const sendChunks = x.h.chat.sendChunks.bind(x.h.chat)
  let error: unknown = new ChunkSendError(new ChatError('other', 'Bad Request: chat not found', { status: 400 }), [])
  let tries = 0
  x.h.chat.sendChunks = async (texts, opts) => {
    tries++
    if (error) {
      const e = error
      error = null
      throw e
    }
    return sendChunks(texts, opts)
  }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'one', kind: 'response' })
  await pass(x.h, 120_000, 5000)
  assert.deepEqual([x.store.outboxGet(1)?.state, tries], ['failed', 1], 'not tried again')
  error = new ChunkSendError(new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 47_000 }), [])
  tries = 0
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r2', text: 'two', kind: 'response' })
  await pass(x.h, 46_000)
  assert.deepEqual([x.store.outboxGet(2)?.state, tries], ['pending', 1])
  await pass(x.h, 2000)
  assert.deepEqual([x.store.outboxGet(2)?.state, tries], ['sent', 2])
})

const oldRow = (key: string, over: Partial<NewOutbox> = {}): NewOutbox => ({
  idemKey: 'old', bodyKey: 'old', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
  session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key },
  writer: 'durable', parts: [{ kind: 'text', body: '[proj] an old answer' }], ...over,
})

test('Send on a row too old to send unasked, with the chat down: it is tried again like any answer, and sent once', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  const key = String(a.h.router.registry.list()[0].key)
  store.enqueue(oldRow(key), a.h.clock.now() - OUTBOX_GIVE_UP_MS - 1)
  const b = await started(store)
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 0, asked: 1 })
  const notice = b.h.chat.sent.at(-1)
  assert.deepEqual(notice?.opts?.rows?.[0]?.map((x) => x.text), ['Send', 'Drop'])
  b.net.down = true
  await b.h.chat.callback({ pressId: 'p1', from: OWNER, data: notice?.opts?.rows?.[0]?.[0]?.data ?? '', message: notice?.id as MessageId })
  await pass(b.h, 30_000)
  assert.deepEqual([store.outboxGet(1)?.state, store.outboxGet(2)?.state], ['failed', 'pending'], 'a new row that is tried again; the old one is over')
  // A router that dies now finds the new row at its start: it is young, and goes out with no question.
  b.net.down = false
  await pass(b.h, 60_000)
  assert.deepEqual(answers(b.h).map(bare), ['[proj] an old answer'])
  assert.equal(store.outboxGet(2)?.state, 'sent')
  assert.equal(b.h.chat.sent.filter((m) => m.opts?.rows).length, 1, 'no second question')
})

test('a notice too old at a start is dropped, with a line in the log; the owner is not asked about it', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  store.enqueue(oldRow('x', { klass: 'notice', session: null, source: 'notice', parts: [{ kind: 'text', body: 'refused: an old refusal' }] }), a.h.clock.now() - OUTBOX_GIVE_UP_MS - 1)
  const b = await started(store)
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 0, asked: 0 })
  await pass(b.h, 5000)
  assert.deepEqual([b.h.chat.sent.length, store.outboxGet(1)?.state], [0, 'dropped'])
})

test('the waits of the outbox', () => {
  assert.deepEqual([...OUTBOX_RETRY_MS], [2_000, 5_000, 15_000, 30_000, 60_000])
  assert.equal(OUTBOX_GIVE_UP_MS, 30 * 60_000)
  assert.equal(REPLY_WAIT_MS, 20_000)
})
