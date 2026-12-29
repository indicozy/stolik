// Faults a review found in the outbox (config outbox "durable"), each with the test that shows it.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { ChatError, type MessageId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox } from '../src/brain/messages-types.ts'
import { onTurnEnded } from '../src/router/handlers/socket.ts'
import { makeIntake } from '../src/router/intake.ts'
import { resumeAtStart } from '../src/router/outbox.ts'
import { sayMustSee } from '../src/router/send.ts'
import { FakeConn, HOME, OWNER, flush, harness } from './helpers/fakes.ts'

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
