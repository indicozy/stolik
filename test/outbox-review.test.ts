// Faults a review found in the outbox (config outbox "durable"), each with the test that shows it.
import './helpers/isolate.ts'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MESSAGES_FILE, openMessages } from '../src/adapters/messages-sqlite.ts'
import { ChatError, type MessageId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox } from '../src/brain/messages-types.ts'
import { onTurnEnded } from '../src/router/handlers/socket.ts'
import { sweep } from '../src/router/handlers/timers.ts'
import { makeIntake } from '../src/router/intake.ts'
import { resumeAtStart } from '../src/router/outbox.ts'
import { sayMustSee } from '../src/router/send.ts'
import { FakeConn, FakeStore, HOME, OWNER, flush, harness } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const FILE = `${PROJ}/out.txt`
const IMAGE = `${PROJ}/shot.png`
const bare = (t: string): string => t.replace(/-...\]/, ']')
type H = ReturnType<typeof harness>
type Mode = 'memory' | 'shadow' | 'durable'

function setup(store: MessagesStore, outbox: Mode = 'durable', over: { queuedChat?: boolean; groupId?: string } = {}): H {
  let h: H | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  h = harness({ intake, outbox, queuedChat: over.queuedChat, ...(over.groupId ? { groupId: over.groupId as never } : {}) })
  h.platform.dirs.add(PROJ)
  h.platform.files.set(FILE, { isFile: true, size: 10 })
  h.platform.files.set(IMAGE, { isFile: true, size: 10 })
  return h
}

async function started(store: MessagesStore = openMessages(':memory:', { next }), outbox: Mode = 'durable', over: { queuedChat?: boolean; groupId?: string } = {}) {
  const h = setup(store, outbox, over)
  await h.router.start()
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return { h, store, conn, s: h.router.registry.list()[0] }
}

async function pass(h: H, ms: number, step = 1000): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    h.clock.advance(Math.min(step, left))
    await flush()
  }
}

type Result = { t: string; reqId?: string; ok?: boolean; delivered?: boolean; error?: string; queued?: boolean }
const resultOf = (conn: FakeConn, reqId: string): Result | undefined => (conn.sent as Result[]).find((m) => m.t === 'reply_result' && m.reqId === reqId)
const answers = (h: H): string[] => h.chat.sent.map((m) => m.text).filter((t) => t.startsWith('[proj'))
const refused = (): Error => Object.assign(new Error('connect ECONNREFUSED 149.154.167.220:443'), { code: 'ECONNREFUSED' })
const timedOut = (): ChatError => new ChatError('other', 'timed out', { transient: true })
const rowOf = (key: string, over: Partial<NewOutbox> = {}): NewOutbox => ({
  idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
  session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key },
  writer: 'durable', kind: 'response', parts: [{ kind: 'text', body: '[proj] from before' }], ...over,
})

// ---------- 1: the turn across a restart ----------

test('1: a turn that began before a restart is a new turn after it: its end-of-turn answer goes out, and so does a reply with the words of the turn before', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the same words', kind: 'response' })
  await flush()
  assert.equal(answers(a.h).length, 1)
  // The owner writes again: a new turn begins, and the router is restarted before the session has said anything in it.
  a.h.agent.receive(a.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()

  const b = await started(store)
  assert.equal(b.s.key, a.s.key)
  b.h.agent.receive(b.conn, { t: 'reply', reqId: 'r2', text: 'the same words', kind: 'response' })
  await flush()
  assert.equal(resultOf(b.conn, 'r2')?.ok, true, 'not taken for the reply of the turn before')
  assert.deepEqual(answers(b.h).map(bare), ['[proj] the same words'])

  // And once more: the next turn begins, the router restarts, and the turn ends with no reply in it.
  b.h.agent.receive(b.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  const d = await started(store)
  await onTurnEnded(d.h.router, d.s, { stopHookActive: false, lastMessage: 'Done.', force: true })
  await flush()
  assert.deepEqual(answers(d.h).map(bare), ['[proj] Done.'], 'the turn has no reply yet, so its last words are forwarded')
})

test('1: within one turn a restart changes nothing: the reply is known as sent, and the end of the turn forwards nothing', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.h.agent.receive(a.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  const b = await started(store)
  b.h.agent.receive(b.conn, { t: 'reply', reqId: 'r2', text: 'the answer', kind: 'response' })
  await flush()
  assert.match(resultOf(b.conn, 'r2')?.error ?? '', /already sent in this turn/)
  await onTurnEnded(b.h.router, b.s, { stopHookActive: false, lastMessage: 'Done.', force: true })
  await flush()
  assert.deepEqual(answers(b.h), [])
})

test('1: a turn that begins in a router that has sent nothing for the session is written too', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the same words', kind: 'response' })
  await flush()
  // A restart, the owner's next prompt, and another restart: the middle router never sent anything for the session.
  const b = await started(store)
  b.h.agent.receive(b.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  const c = await started(store)
  c.h.agent.receive(c.conn, { t: 'reply', reqId: 'r2', text: 'the same words', kind: 'response' })
  await flush()
  assert.equal(resultOf(c.conn, 'r2')?.ok, true)
  assert.deepEqual(answers(c.h).map(bare), ['[proj] the same words'])
})

test('1: a turn with a reply before the restart: its end forwards nothing after it', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  a.h.agent.receive(a.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  const b = await started(store)
  await onTurnEnded(b.h.router, b.s, { stopHookActive: false, lastMessage: 'Done.', force: true })
  await flush()
  assert.deepEqual(answers(b.h), [])
})

// ---------- 2: through the real chat queue ----------

test('2: through the real chat queue, a reply that is tried again is not reported as "could not be sent"; it arrives once', async () => {
  const x = await started(undefined, 'durable', { queuedChat: true })
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let fails = 3
  let calls = 0
  x.h.chat.sendText = async (text, opts) => {
    calls++
    if (text.startsWith('[proj') && fails-- > 0) throw timedOut()
    return sendText(text, opts)
  }
  x.s.pendingTg = { messageId: 'tg:77' as MessageId, thread: null, replied: false }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(x.h, 1500)
  assert.equal(calls, 1, 'the queue did not try again by itself, and said nothing of a failure')
  await pass(x.h, 60_000)
  assert.deepEqual(x.h.chat.sent.map((m) => m.text.replace(/-...\]/, ']')), ['[proj] (possible repeat) the answer'])
  assert.equal(x.h.chat.sent[0].opts?.replyTo, 'tg:77')
  assert.equal(calls, 4, 'three tries with no result and the one that went through')
  assert.equal(resultOf(x.conn, 'r1')?.ok, true)
})

test('2: through the real chat queue, a long answer with a chunk that fails once goes out whole, each chunk once', async () => {
  const x = await started(undefined, 'durable', { queuedChat: true })
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let n = 0
  x.h.chat.sendText = async (text, opts) => {
    if (++n === 2) throw new ChatError('other', 'Bad Gateway', { status: 502, transient: true })
    return sendText(text, opts)
  }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'a'.repeat(9000), kind: 'response', files: [FILE] })
  await pass(x.h, 10_000)
  const row = x.store.outboxGet(1)
  assert.equal(row?.state, 'sent')
  assert.equal(x.h.chat.sent.length, (row?.parts.length ?? 0) - 1, 'every chunk once')
  assert.ok(x.h.chat.sent.every((m) => !m.text.includes('possible repeat')), 'a 502 is known not to be sent')
  assert.equal(x.h.chat.files.length, 1)
})

// ---------- 7: no row is left without a lane ----------

test('7: a row written in the step in which a lane ends is sent at once', async () => {
  const x = await started()
  const outboxOpen = x.store.outboxOpen.bind(x.store)
  let armed = false
  let done = false
  x.store.outboxOpen = (now) => {
    const rows = outboxOpen(now)
    // The lane looks for its next row and finds none: in this very step another notice is written.
    if (armed && !done && rows.length === 0 && x.h.chat.sent.length === 1) {
      done = true
      queueMicrotask(() => void sayMustSee(x.h.router, 'second'))
    }
    return rows
  }
  armed = true
  await sayMustSee(x.h.router, 'first')
  await flush()
  assert.equal(done, true)
  assert.deepEqual(x.h.chat.sent.map((m) => m.text), ['first', 'second'])
})

// ---------- 3 and 5: files with a passing failure ----------

// The fake's sendFile, answered with what `errors` holds, one per call (null: it goes through).
function filesFail(h: H, errors: Array<unknown | null>): { tries: () => number } {
  const sendFile = h.chat.sendFile.bind(h.chat)
  let n = 0
  h.chat.sendFile = async (path, asPhoto, target) => {
    const e = errors[Math.min(n++, errors.length - 1)]
    if (e) {
      // Like an adapter: the bytes are read before the upload.
      target?.load?.()
      throw e
    }
    return sendFile(path, asPhoto, target)
  }
  return { tries: () => n }
}

test('3: a file whose upload ended with no result is sent again with a line before it that says so', async () => {
  const x = await started()
  const files = filesFail(x.h, [timedOut(), null])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await pass(x.h, 5000)
  assert.equal(x.store.outboxGet(1)?.state, 'sent')
  assert.equal(files.tries(), 2)
  assert.deepEqual(x.h.chat.sent.map((m) => bare(m.text)), ['[proj] here it is', '[proj] (possible repeat) out.txt may arrive twice: its first upload ended with no result.'])
  assert.equal(x.h.chat.files.length, 1)
})

test('3: the line is said once, also when the uploads after it are refused and tried again', async () => {
  const x = await started()
  const tooMany = (): ChatError => new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 1000 })
  const files = filesFail(x.h, [timedOut(), tooMany(), tooMany(), null])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await pass(x.h, 10_000)
  assert.deepEqual([x.store.outboxGet(1)?.state, files.tries()], ['sent', 4])
  assert.equal(x.h.chat.sent.filter((m) => m.text.includes('may arrive twice')).length, 1)
})

test('3: a file that was certainly not sent is sent again with no such line', async () => {
  const x = await started()
  filesFail(x.h, [refused(), null])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await pass(x.h, 5000)
  assert.deepEqual([x.store.outboxGet(1)?.state, x.h.chat.sent.length, x.h.chat.files.length], ['sent', 1, 1])
})

test('3: an upload that ends with no result twice is not tried a third time: the owner is asked', async () => {
  const x = await started()
  const files = filesFail(x.h, [timedOut()])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await pass(x.h, 40 * 60_000, 10_000)
  assert.equal(files.tries(), 2, 'two uploads, not one a minute for half an hour')
  assert.equal(x.store.outboxGet(1)?.state, 'failed')
  const notice = x.h.chat.sent.at(-1)
  assert.equal(notice?.text, 'An answer from proj could not be sent: the upload of out.txt ended twice with no result; it may have arrived.')
  assert.deepEqual(notice?.opts?.rows?.[0]?.map((b) => b.text), ['Try again', 'Drop'])
  assert.equal(x.h.chat.sent.filter((m) => m.text.includes('may arrive twice')).length, 1)
})

test('5: an optional image that was certainly not sent is skipped, and the answer is sent', async () => {
  const x = await started()
  const files = filesFail(x.h, [refused()])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: `see ${IMAGE}`, kind: 'response' })
  await flush()
  const row = x.store.outboxGet(1)
  assert.deepEqual([row?.state, row?.parts.map((p) => p.state), files.tries()], ['sent', ['sent', 'skipped'], 1])
  assert.equal(resultOf(x.conn, 'r1')?.ok, true)
})

test('5: an optional image whose upload ended with no result gets one more try, then it is skipped', async () => {
  const x = await started()
  const files = filesFail(x.h, [timedOut()])
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: `see ${IMAGE}`, kind: 'response' })
  await pass(x.h, 5000)
  const row = x.store.outboxGet(1)
  assert.deepEqual([row?.state, row?.parts.map((p) => p.state), files.tries()], ['sent', ['sent', 'skipped'], 2])
  assert.equal(x.h.chat.sent.filter((m) => m.opts?.rows).length, 0, 'the owner is not asked about it')
  await pass(x.h, 40 * 60_000, 30_000)
  assert.equal(files.tries(), 2)
})

// ---------- 4: one question per failed row, one new row per question ----------

async function failedRow(x: Awaited<ReturnType<typeof started>>): Promise<void> {
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let first = true
  x.h.chat.sendText = async (text, opts) => {
    if (first && text.startsWith('[proj')) {
      first = false
      throw new ChatError('other', 'Bad Request: chat not found', { status: 400 })
    }
    return sendText(text, opts)
  }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
}

test('4: a failed row is put to the owner once, also when two parts of the router come to ask at the same moment', async () => {
  const x = await started()
  // The notice is slow: while it is out, the start asks about what is unasked.
  const sendText = x.h.chat.sendText.bind(x.h.chat)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  x.h.chat.sendText = async (text, opts) => {
    if (text.startsWith('[proj')) throw new ChatError('other', 'Bad Request: chat not found', { status: 400 })
    await gate
    return sendText(text, opts)
  }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  const resumed = resumeAtStart(x.h.router)
  await flush()
  release()
  await resumed
  await flush()
  assert.equal(x.h.chat.sent.filter((m) => m.opts?.rows).length, 1)
})

test('4: a second button of the same row does not send the answer a second time; it is taken off when the first is pressed', async () => {
  const x = await started()
  await failedRow(x)
  const notice = x.h.chat.sent.at(-1)
  const first = notice?.opts?.rows?.[0]?.[0]?.data ?? ''
  // A second question about the same row, as a router before this fix could leave it.
  const now = x.h.clock.now()
  x.store.button({ kind: 'outbox', ref: 'aaaaaaaaaaaa', messageId: 'tg:900' as MessageId, dm: true, inboxId: null, outboxId: 1, payload: { text: 'again' }, expiresAt: now + 3_600_000 }, now)
  await x.h.chat.callback({ pressId: 'p1', from: OWNER, data: first, message: notice?.id as MessageId })
  await flush()
  assert.equal(answers(x.h).length, 1)
  assert.equal(x.store.buttonBy('outbox', 'aaaaaaaaaaaa')?.state, 'void', 'the other button of the row is ended')
  assert.ok(x.h.chat.keyboards.some((k) => k.messageId === 'tg:900' && k.rows.length === 0), 'and its keyboard is taken off')

  // A button that is still live for a row that was sent again (the other button was not ended in time).
  x.store.button({ kind: 'outbox', ref: 'bbbbbbbbbbbb', messageId: 'tg:901' as MessageId, dm: true, inboxId: null, outboxId: 1, payload: { text: 'again' }, expiresAt: now + 3_600_000 }, now)
  await x.h.chat.callback({ pressId: 'p2', from: OWNER, data: 'ob:bbbbbbbbbbbb:t', message: 'tg:901' as MessageId })
  await flush()
  assert.equal(answers(x.h).length, 1, 'not sent a second time')
  assert.equal(x.h.chat.answers.at(-1)?.text, 'Already sent again.')
  assert.equal(x.store.outboxGet(3), null, 'no third row')
})

// ---------- 6: the notice of a failed row finds a place, and gives up ----------

test('6: the notice of a failed row whose topic is gone goes to General', async () => {
  const store = openMessages(':memory:', { next })
  const h = setup(store, 'durable', { groupId: '-1001' })
  await h.router.start()
  h.chat.goneThreads.add(555 as never)
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = async (text, opts) => {
    if (text.startsWith('[proj')) throw new ChatError('other', 'Bad Request: chat not found', { status: 400 })
    return sendText(text, opts)
  }
  store.enqueue(rowOf('gone:1', { target: { thread: 555 as never } }), h.clock.now())
  await resumeAtStart(h.router)
  await flush()
  const notice = h.chat.sent.at(-1)
  assert.match(notice?.text ?? '', /^An answer from proj could not be sent/)
  assert.deepEqual([notice?.opts?.thread, notice?.opts?.dm, notice?.chat], [undefined, undefined, 'group'])
  await pass(h, 10 * 60_000, 10_000)
  assert.equal(h.chat.sent.filter((m) => m.opts?.rows).length, 1)
})

test('6: a notice that can be shown nowhere is not tried for ever', async () => {
  const x = await started()
  let tries = 0
  x.h.chat.sendText = async () => {
    tries++
    throw new ChatError('other', 'Bad Request: chat not found', { status: 400 })
  }
  x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await pass(x.h, 60 * 60_000, 10_000)
  const after = tries
  assert.ok(after <= 1 + 10, `the notice was tried ${after - 1} times`)
  await pass(x.h, 6 * 60 * 60_000, 60_000)
  assert.equal(tries, after, 'and then no more')
  assert.ok(x.h.logger.lines.some((l) => /outbox: the notice for row 1 is given up/.test(l)))
})

// ---------- 9: back from "durable" ----------

for (const mode of ['memory', 'shadow'] as const) {
  test(`9: a start with "${mode}" after "durable": the owner is told once how many answers were left, and they are ended`, async () => {
    const store = openMessages(':memory:', { next })
    const a = await started(store)
    const sendText = a.h.chat.sendText.bind(a.h.chat)
    let down = true
    a.h.chat.sendText = async (text, opts) => {
      if (down) throw refused()
      return sendText(text, opts)
    }
    a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'one', kind: 'response' })
    await flush()
    void sayMustSee(a.h.router, 'a notice that waits')
    await flush()
    down = false
    assert.deepEqual([store.outboxGet(1)?.state, store.outboxGet(2)?.state], ['pending', 'pending'])

    const b = await started(store, mode)
    await resumeAtStart(b.h.router)
    await flush()
    assert.deepEqual(b.h.chat.sent.map((m) => m.text), ['1 answer written before the restart was not sent: the outbox is switched off now (config outbox). Ask the session for it again.'])
    assert.deepEqual([store.outboxGet(1)?.state, store.outboxGet(1)?.settledAt === null], ['dropped', false])
    await resumeAtStart(b.h.router)
    await pass(b.h, 120_000, 10_000)
    assert.equal(b.h.chat.sent.length, 1, 'said once, and nothing is sent')
  })
}

test('9: a tap on Try again while the outbox is off says so, and sends nothing', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  await failedRow(a)
  const notice = a.h.chat.sent.at(-1)
  const b = await started(store, 'memory')
  await resumeAtStart(b.h.router)
  await b.h.chat.callback({ pressId: 'p1', from: OWNER, data: notice?.opts?.rows?.[0]?.[0]?.data ?? '', message: notice?.id as MessageId })
  await flush()
  assert.equal(b.h.chat.answers.at(-1)?.text, 'Not available: the outbox is switched off.')
  assert.deepEqual(answers(b.h), [])
  assert.equal(store.outboxGet(2), null)
  assert.ok(b.h.chat.rowEdits.every((e) => !/Sending/.test(e.text)))
})

test('9: a question nobody answered within 24 hours ends: the row is dropped and the buttons go', async () => {
  const store = openMessages(':memory:', { next })
  const a = await started(store)
  store.enqueue(rowOf(String(a.s.key)), a.h.clock.now() - 31 * 60_000)
  const b = await started(store)
  assert.deepEqual(await resumeAtStart(b.h.router), { resumed: 0, asked: 1 })
  const notice = b.h.chat.sent.at(-1)
  assert.deepEqual(notice?.opts?.rows?.[0]?.map((x) => x.text), ['Send', 'Drop'])
  b.h.clock.advance(24 * 60 * 60_000 + 1000)
  sweep(b.h.router)
  await flush()
  assert.equal(store.outboxGet(1)?.state, 'dropped')
  assert.equal(store.liveButtons('outbox').length, 0)
  assert.match(b.h.chat.rowEdits.at(-1)?.text ?? '', /Not sent: nobody chose within 24 hours\.$/)
  await b.h.chat.callback({ pressId: 'p1', from: OWNER, data: notice?.opts?.rows?.[0]?.[0]?.data ?? '', message: notice?.id as MessageId })
  await flush()
  assert.deepEqual(answers(b.h), [])
})

// ---------- 10: a file of schema 1, and a stop while a send is out ----------

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stolik-outbox-review-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

type Raw = { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): unknown; all(...args: unknown[]): Array<Record<string, unknown>>; get(...args: unknown[]): Record<string, unknown> | undefined }; close(): void }
function raw(path: string): Raw {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => Raw }
  return new DatabaseSync(path)
}

test('10: a real file of schema 1 (no mark, writer, kind, no turns) is opened, gains them, and its rows are read; the build before can still use it', async () => {
  const dir = tempDir()
  const path = join(dir, MESSAGES_FILE)
  const old = raw(path)
  old.exec(readFileSync(new URL('./fixtures/messages-schema-1.sql', import.meta.url), 'utf8'))
  old.prepare('INSERT INTO meta (schema_version, min_reader, created_at, last_alive_at) VALUES (1, 1, 1000, 1000)').run()
  old.prepare(`INSERT INTO outbox (idem_key, body_key, source, klass, session, turn, target, level, state, attempts, created_at)
      VALUES ('k', 'b', 'reply', 'answer', ?, 3, '{}', 'default', 'pending', 0, ?)`).run(JSON.stringify({ agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key: '4242:start-4242' }), 1_700_000_000_000)
  old.prepare("INSERT INTO outbox_parts (outbox_id, seq, kind, body, optional, state, may_repeat) VALUES (1, 0, 'text', '[proj] written by the build before', 0, 'pending', 0)").run()
  const columns = (table: string): string[] => raw(path).prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name))
  assert.ok(!columns('outbox_parts').includes('mark') && !columns('outbox').includes('writer') && !columns('outbox').includes('kind'), 'the fixture is of schema 1')
  old.close()

  const store = openMessages(dir, { next })
  assert.deepEqual(store.notices, [], 'not set aside, nothing to tell')
  const row = store.outboxGet(1)
  assert.deepEqual([row?.writer, row?.kind, row?.turn, row?.parts[0].mark, row?.parts[0].body], [null, null, 3, null, '[proj] written by the build before'])
  assert.equal(store.outboxTurn('4242:start-4242'), 0)
  store.setOutboxTurn('4242:start-4242', 4, 2000)
  assert.equal(store.outboxTurn('4242:start-4242'), 4)
  const fresh = store.enqueue(rowOf('4242:start-4242', { idemKey: 'new' }), 1_700_000_000_000)
  assert.equal(typeof store.outboxGet(fresh.id)?.parts[0].mark, 'string')

  // A durable start does not send the row with no writer; it sends its own.
  const h = setup(store)
  await h.router.start()
  await resumeAtStart(h.router)
  await flush()
  assert.deepEqual(h.chat.sent.map((m) => bare(m.text)), ['[proj] from before'])
  assert.equal(store.outboxGet(1)?.state, 'pending')
  store.close()

  const after2 = raw(path)
  assert.ok(columns('outbox_parts').includes('mark') && columns('outbox').includes('writer') && columns('outbox').includes('kind'))
  assert.deepEqual({ ...after2.prepare('SELECT schema_version, min_reader FROM meta').get() }, { schema_version: 2, min_reader: 1 }, 'min_reader 1: the build before still opens the file')
  // What the build before does with it: its statements name the columns it knows.
  after2.prepare("INSERT INTO outbox (idem_key, body_key, source, klass, target, state, attempts, created_at) VALUES ('o', 'o', 'reply', 'answer', '{}', 'pending', 0, 5)").run()
  after2.prepare("INSERT INTO outbox_parts (outbox_id, seq, kind, body, optional, state, may_repeat) VALUES (3, 0, 'text', 'x', 0, 'pending', 0)").run()
  assert.equal(after2.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n, 3)
  after2.close()
})

test('10: a stop while a send is out: the row stays open with no try counted, and the next start sends it once', async () => {
  const dir = tempDir()
  const a = await started(openMessages(dir, { next }))
  let fail: (e: unknown) => void = () => {}
  let calls = 0
  a.h.chat.sendText = (): Promise<MessageId> => {
    calls++
    return new Promise<MessageId>((_resolve, reject) => {
      fail = reject
    })
  }
  // The chat queue ends what it holds when the router stops.
  a.h.chat.stop = async () => {
    fail(new Error('outbound queue is shutting down'))
    await flush()
  }
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  assert.deepEqual([calls, a.store.outboxGet(1)?.parts[0].state], [1, 'sending'])
  await a.h.router.stop()
  await pass(a.h, 120_000, 10_000)
  assert.equal(calls, 1, 'no try after the stop')

  const store = openMessages(dir, { next })
  const row = store.outboxGet(1)
  assert.deepEqual([row?.state, row?.attempts, row?.nextTryAt, row?.parts[0].state, row?.parts[0].mayRepeat], ['pending', 0, null, 'pending', false])
  const b = await started(store)
  await resumeAtStart(b.h.router)
  await pass(b.h, 5000)
  assert.deepEqual(answers(b.h).map(bare), ['[proj] the answer'], 'once, with no note of a repeat: the queue had not sent it')
  assert.equal(store.outboxGet(1)?.attempts, 0)
  await b.h.router.stop()
})

test('10: a stop while a send is out that ends with no result: the next start sends it as a possible repeat, and no try was counted', async () => {
  const dir = tempDir()
  const a = await started(openMessages(dir, { next }))
  let fail: (e: unknown) => void = () => {}
  a.h.chat.sendText = (): Promise<MessageId> => new Promise<MessageId>((_resolve, reject) => {
    fail = reject
  })
  a.h.chat.stop = async () => {
    fail(timedOut())
    await flush()
  }
  a.h.agent.receive(a.conn, { t: 'reply', reqId: 'r1', text: 'the answer', kind: 'response' })
  await flush()
  await a.h.router.stop()

  const store = openMessages(dir, { next })
  const row = store.outboxGet(1)
  assert.deepEqual([row?.state, row?.attempts, row?.nextTryAt, row?.parts[0].state, row?.parts[0].mayRepeat], ['pending', 0, null, 'unknown', true])
  const b = await started(store)
  await resumeAtStart(b.h.router)
  await pass(b.h, 5000)
  assert.deepEqual(answers(b.h).map(bare), ['[proj] (possible repeat) the answer'])
  await b.h.router.stop()
})

// ---------- the end of a turn after the grace of an earlier Stop ----------

// UserPromptSubmit, Stop, more than a minute, a reply, Stop: the session replied, so the last words of the turn are not
// forwarded. "durable" must decide as "memory" does, also when the router restarts in the middle.
for (const mode of ['memory', 'durable'] as const) {
  for (const restart of ['none', 'after the first Stop', 'after the reply'] as const) {
    test(`${mode}: a reply after the grace of a Stop still counts for the next Stop (restart: ${restart})`, async () => {
      const messages = openMessages(':memory:', { next })
      const ledger = new FakeStore()
      const begin = async (at?: number) => {
        let h: H | null = null
        const quiet = (): void => {}
        const intake = makeIntake(messages, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
        h = harness({ intake, outbox: mode, store: ledger })
        if (at !== undefined) h.clock.advance(at - h.clock.now())
        h.platform.dirs.add(PROJ)
        h.platform.away = true
        await h.router.start()
        const conn = new FakeConn()
        h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
        await flush()
        return { h, conn, s: h.router.registry.list()[0] }
      }
      const stop = async (x: Awaited<ReturnType<typeof begin>>, text: string): Promise<void> => {
        await onTurnEnded(x.h.router, x.s, { stopHookActive: false, lastMessage: text })
        await flush()
      }
      let x = await begin()
      x.h.agent.receive(x.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
      await flush()
      await stop(x, 'Shall I go on?')
      assert.deepEqual(answers(x.h).map(bare), ['[proj] Shall I go on?'], 'the first Stop forwards: nothing was said in the turn yet')
      const sentBefore = answers(x.h).length
      if (restart === 'after the first Stop') x = await begin(x.h.clock.now())
      x.h.clock.advance(61_000)
      x.h.agent.receive(x.conn, { t: 'reply', reqId: 'r1', text: 'I went on and it is done.', kind: 'response' })
      await flush()
      assert.equal(resultOf(x.conn, 'r1')?.ok, true)
      if (restart === 'after the reply') x = await begin(x.h.clock.now())
      x.h.clock.advance(5_000)
      await stop(x, 'Is that all?')
      const all = restart === 'none' ? answers(x.h).slice(sentBefore) : answers(x.h).filter((t) => !t.includes('Shall I go on?'))
      assert.deepEqual(all.filter((t) => t.includes('Is that all?')), [], 'the session replied in this turn: its last words are not forwarded')
    })
  }
}
