// isQuiet (core.ts): whether a restart now would cut something off, and why. `status` reports it as quiet and busyWhy.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import type { ChatId, MessageId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import { isQuiet } from '../src/router/core.ts'
import { onCtl, statusFields } from '../src/router/handlers/socket.ts'
import { makeIntake } from '../src/router/intake.ts'
import { IN_TURN_IDLE_MS } from '../src/router/state.ts'
import { FakeConn, HOME, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`

async function withSession(h: ReturnType<typeof harness>) {
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return h.router.registry.list()[0]
}

function withStore(outbox: 'memory' | 'durable' = 'memory') {
  const store = openMessages(':memory:', { next })
  let h: ReturnType<typeof harness> | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  h = harness({ intake, outbox })
  return { h, store }
}

test('quiet with nothing open, also with no message store; status says so', async () => {
  const h = harness()
  await withSession(h)
  assert.deepEqual(isQuiet(h.router), { quiet: true, why: '' })
  const fields = statusFields(h.router)
  assert.deepEqual([fields.quiet, fields.busyWhy], [true, ''])
  assert.deepEqual(isQuiet(withStore().h.router), { quiet: true, why: '' })
})

test('not quiet during a turn the owner started from the phone, with the reason; a turn from the desk does not count', async () => {
  const h = harness()
  const s = await withSession(h)
  s.inTurn = true
  s.lastActive = h.clock.now()
  assert.equal(isQuiet(h.router).quiet, true, 'a turn started at the desk is not held')
  s.pendingTg = { messageId: '5' as MessageId, thread: null, replied: false }
  assert.deepEqual(isQuiet(h.router), { quiet: false, why: 'proj is working on a message from the phone' })
  const fields = statusFields(h.router)
  assert.deepEqual([fields.quiet, fields.busyWhy], [false, 'proj is working on a message from the phone'])
  // A turn nobody heard of for 15 minutes is not taken as running any more.
  h.clock.advance(IN_TURN_IDLE_MS)
  assert.equal(isQuiet(h.router).quiet, true)
  s.lastActive = h.clock.now()
  s.inTurn = false
  assert.equal(isQuiet(h.router).quiet, true, 'the turn is over')
})

test('not quiet while a session is starting', async () => {
  const h = harness()
  await h.router.start()
  h.router.spawns.set('/x', {} as never)
  assert.deepEqual(isQuiet(h.router), { quiet: false, why: 'a session is starting' })
})

test('not quiet while a message from the chat is being handled, in every mode with a store', () => {
  const { h, store } = withStore()
  store.intake({ kind: 'press', intakeKey: 'k1', press: { pressId: 'p1', from: OWNER, data: 'x', message: '7' as MessageId, chat: { kind: 'dm', id: '' as ChatId, thread: null } } }, h.clock.now())
  assert.deepEqual(isQuiet(h.router), { quiet: false, why: 'a message from the chat is being handled' })
})

test('not quiet while a part of an answer is on its way; a row that waits for its next try does not hold a restart', () => {
  const { h, store } = withStore('durable')
  const { id } = store.enqueue({
    idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: null, writer: 'durable', parts: [{ kind: 'text', body: 'one' }],
  }, h.clock.now())
  assert.equal(isQuiet(h.router).quiet, true, 'stored and not being sent: the next start sends it')
  store.partStart(id, 0, h.clock.now())
  assert.deepEqual(isQuiet(h.router), { quiet: false, why: 'an answer is being sent' })
  store.partDone(id, 0, '9' as MessageId, h.clock.now())
  assert.equal(isQuiet(h.router).quiet, true)
})

test('inbox "shadow" (the live config): a message that was handled leaves nothing open, so the router is quiet again', async () => {
  const { h } = withStore()
  await withSession(h)
  await h.chat.inbound(textFrom('hello'))
  await flush()
  assert.deepEqual(isQuiet(h.router), { quiet: true, why: '' })
})

// ---------- the session that asks ----------

function ctlConn() {
  const sent: Array<Record<string, unknown>> = []
  return { sent, c: { send: (m: object) => sent.push(m as Record<string, unknown>), end: () => {}, destroyed: false } }
}

test('the turn of the session that asks is left out, and nothing else of it; another session still counts', async () => {
  const { h, store } = withStore('durable')
  const s = await withSession(h)
  s.inTurn = true
  s.lastActive = h.clock.now()
  s.pendingTg = { messageId: '5' as MessageId, thread: null, replied: false }
  assert.equal(s.pid, 4242)
  assert.equal(isQuiet(h.router).quiet, false)
  assert.deepEqual(isQuiet(h.router, { askerPid: 4242 }), { quiet: true, why: '' })
  assert.equal(isQuiet(h.router, { askerPid: 999 }).quiet, false, 'a pid no session has changes nothing')
  assert.equal(isQuiet(h.router, { askerPid: null }).quiet, false)

  // An answer of the asking session that is on its way still holds the restart.
  const { id } = store.enqueue({
    idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: null, writer: 'durable', parts: [{ kind: 'text', body: 'one' }],
  }, h.clock.now())
  store.partStart(id, 0, h.clock.now())
  assert.deepEqual(isQuiet(h.router, { askerPid: 4242 }), { quiet: false, why: 'an answer is being sent' })
  store.partDone(id, 0, '9' as MessageId, h.clock.now())

  // A second session in a phone turn is not the one that asks.
  h.platform.dirs.add(`${HOME}/other`)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: `${HOME}/other` })
  await flush()
  const other = h.router.registry.list().find((x) => x.pid === 5151)
  assert.ok(other)
  other.inTurn = true
  other.lastActive = h.clock.now()
  other.pendingTg = { messageId: '6' as MessageId, thread: null, replied: false }
  assert.deepEqual(isQuiet(h.router, { askerPid: 4242 }), { quiet: false, why: 'other is working on a message from the phone' })
})

test('status: a request with the claude pid of the caller leaves that session\'s turn out; without it, or with a pid that is no number, as before', async () => {
  const h = harness()
  const s = await withSession(h)
  s.inTurn = true
  s.lastActive = h.clock.now()
  s.pendingTg = { messageId: '5' as MessageId, thread: null, replied: false }
  const ask = (msg: Record<string, unknown>): Record<string, unknown> => {
    const { sent, c } = ctlConn()
    onCtl(h.router, c as never, { cmd: 'status', ...msg })
    return sent[0]
  }
  assert.deepEqual([ask({}).quiet, ask({}).busyWhy], [false, 'proj is working on a message from the phone'])
  assert.deepEqual([ask({ claudePid: 4242 }).quiet, ask({ claudePid: 4242 }).busyWhy], [true, ''])
  assert.equal(ask({ claudePid: 77 }).quiet, false)
  assert.equal(ask({ claudePid: '4242' }).quiet, false)
})
