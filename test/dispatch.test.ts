// Mode "keep" (dispatch.ts): a message for a session that cannot take it now waits in the message store and goes on when
// the session is back. Never twice, never past an older one, never to another session or to other rights.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { KeyedSerial } from '../src/adapters/chat/telegram.ts'
import type { ChatId } from '../src/brain/chat-types.ts'
import { AUTO_DELIVER_MS, next } from '../src/brain/inbox.ts'
import type { MessagesStore } from '../src/brain/messages-types.ts'
import type { Session } from '../src/brain/sessions.ts'
import { canReceiveNow, wake } from '../src/router/dispatch.ts'
import { setLocked } from '../src/router/handlers/socket.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SWEEP_MS } from '../src/router/shared.ts'
import { SPAWN_FLUSH_DELAY_MS } from '../src/router/state.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${process.env.HOME ?? '/home'}/proj-keep`
const NAME = 'proj-keep'
const MIN = 60_000
const KEPT = `${NAME} is not connected. I keep your message and send it when it is back.`
const OLD = `Not delivered: ${NAME} is not connected right now. Send it again in a moment.`

// A change the message store refused, or a message that ended without an outcome, fails the test process: a test must not
// pass over a row that was silently left as it was.
function storeLog(line: string): void {
  if (!/not kept|ended without an outcome/.test(line)) return
  process.stderr.write(`message store: ${line}\n`)
  process.exitCode = 1
}

type H = Awaited<ReturnType<typeof run>>

function newStore(): MessagesStore {
  return openMessages(':memory:', { next })
}

// One run of the router on the store. `away` holds the sessions that cannot take a message now: they stay in the
// registry, as a session does whose channel is reconnecting.
async function run(s: MessagesStore, mode: IntakeMode = 'keep', ml?: { transcribe: () => Promise<string>; close: () => void }) {
  let now = (): number => 0
  const intake = makeIntake(s, { now: () => now(), log: storeLog, notice: () => {}, alert: () => {}, fatal: () => {} }, mode)
  const h = harness({ intake, ...(ml ? { ml } : {}) })
  now = () => h.clock.now()
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  const serial = new KeyedSerial()
  const onInbound = h.chat.onInbound.bind(h.chat)
  h.chat.onInbound = fn => onInbound(m => serial.run(`${m.chat.id}|${m.chat.thread ?? ''}`, () => fn(m)))
  const away = new Set<string>()
  const connected = h.agent.isConnected.bind(h.agent)
  const sendTo = h.agent.sendToSession.bind(h.agent)
  h.agent.isConnected = key => !away.has(String(key)) && connected(key)
  h.agent.sendToSession = (key, content, meta) => !away.has(String(key)) && sendTo(key, content, meta)
  await h.router.start()
  await flush()
  return { ...h, intake, away }
}

// The session of `pid` registers (again). It is the same session when the pid is the same.
async function connect(h: H, pid = 4242, cwd = PROJ): Promise<Session> {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: pid, cwd })
  await flush()
  const s = h.router.registry.list().find(x => x.pid === pid)
  assert.ok(s, `the session of pid ${pid} is registered`)
  return s
}

// The session comes back: its channel registers again, and the router waits a moment before it hands anything over.
async function back(h: H, s: Session): Promise<void> {
  h.away.delete(String(s.key))
  await connect(h, s.pid ?? 0, s.cwd)
  await pass(h, SPAWN_FLUSH_DELAY_MS)
}

async function pass(h: H, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}

const row = (s: MessagesStore, n: number) => s.byMessage('' as ChatId, tgMsg(n))
const got = (h: H): string[] => h.agent.sent.map(x => x.content)
const said = (h: H, text: string): number => h.chat.texts().filter(t => t.includes(text)).length
const to = (h: H, text: string, n: number, name = NAME) => h.chat.inbound(textFrom(`to ${name}: ${text}`, { messageId: tgMsg(n) }))

// The buttons of the notice with these words.
function buttons(h: H, words: string): string[] {
  const m = h.chat.sent.find(x => x.text.includes(words))
  return (m?.opts?.rows ?? []).flat().map(b => b.data ?? '')
}

test('a message for a session that is not connected waits, the owner is told, and it arrives once when the session connects', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  assert.equal(canReceiveNow(h.router, ses), false)
  await to(h, 'hello', 10)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'not-connected')
  assert.equal(row(s, 10)?.target?.name, NAME)
  assert.equal(row(s, 10)?.prepared?.body, 'hello', 'the row holds what the session will get')
  assert.equal(row(s, 10)?.step, null, 'no hand-over was begun')
  assert.equal(said(h, KEPT), 1)
  assert.equal(said(h, 'Not delivered'), 0)
  assert.deepEqual(h.chat.reactions.map(r => r.emoji), ['😴'])
  assert.ok(h.audit.events.some(e => e.event === 'inbound_outcome' && e.outcome === 'queued'), 'the outcome is queued')
  assert.ok(!h.audit.events.some(e => e.event === 'inbound_outcome' && e.outcome === 'failed'), 'never failed')

  await back(h, ses)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
  // Nothing more happens: not at a second register, not at the sweeps.
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  await wake(h.router, {})
  assert.deepEqual(got(h), ['hello'], 'handed over once')
  assert.equal(said(h, KEPT), 1, 'said once')
})

test('a session that refuses the hand-over while it is connected keeps the message too, and the next look delivers it', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  const sendTo = h.agent.sendToSession
  h.agent.sendToSession = () => false
  await to(h, 'hello', 10)
  assert.equal(row(s, 10)?.reason, 'not-connected')
  assert.equal(row(s, 10)?.step, null, 'a restart must not take it for a possible repeat')
  h.agent.sendToSession = sendTo
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
  assert.equal(ses.pendingTg?.messageId, tgMsg(10))
})

test('three waiting messages arrive in the order sent, and a fourth sent during the wake comes last', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'one', 10)
  await to(h, 'two', 11)
  await to(h, 'three', 12)
  // The fourth comes in the moment the first is handed over: the session is connected then, and it must still wait.
  const sendTo = h.agent.sendToSession
  let fourth: Promise<void> | null = null
  h.agent.sendToSession = (key, content, meta) => {
    const ok = sendTo(key, content, meta)
    if (content === 'one') fourth = to(h, 'four', 13)
    return ok
  }
  await back(h, ses)
  await fourth
  await flush()
  assert.deepEqual(got(h), ['one', 'two', 'three', 'four'])
  for (const n of [10, 11, 12, 13]) assert.equal(row(s, n)?.state, 'handed')
})

test('a message for a connected session waits while an older one for it still waits, so it does not overtake', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'one', 10)
  // The session is back, but nothing woke the first message yet.
  h.away.delete(String(ses.key))
  await to(h, 'two', 11)
  assert.deepEqual(got(h), [], 'the newer one does not go first')
  assert.equal(row(s, 11)?.reason, 'not-connected')
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['one', 'two'])
})

test('a message that comes in while the last waiting one is being handed over does not pass it', async () => {
  const s = newStore()
  // The gate is asked before every hand-over, and it takes its time for the first message.
  let open: () => void = () => {}
  const slow = new Promise<void>(done => { open = done })
  let asked = 0
  const gate = async (): Promise<null> => {
    if (++asked === 1) await slow
    return null
  }
  const h = await run(s)
  ;(h.router as unknown as { addons: { gate: typeof gate } }).addons = { gate }
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'one', 10)
  await back(h, ses)
  assert.equal(asked, 1, 'the first is at the gate')
  assert.deepEqual(got(h), [])
  await to(h, 'two', 11)
  assert.deepEqual(got(h), [], 'the second waits behind it')
  open()
  await flush()
  await flush()
  assert.deepEqual(got(h), ['one', 'two'])
  assert.equal(row(s, 11)?.state, 'handed')
})

test('a message for a session that has just registered does not pass the messages that wait for its start', async () => {
  const s = newStore()
  const h = await run(s)
  await h.chat.inbound(textFrom(`new ${NAME} @claude: one`, { messageId: tgMsg(10) }))
  await h.chat.inbound(textFrom(`new ${NAME} @claude: two`, { messageId: tgMsg(11) }))
  assert.equal(row(s, 10)?.reason, 'starting', JSON.stringify(h.chat.texts()))
  const token = row(s, 10)?.spawnToken
  assert.ok(token)
  // The session registers; its queue is flushed a moment later. A message sent to it by name in between must come last.
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 777, cwd: PROJ, spawnToken: token })
  await flush()
  await to(h, 'three', 12)
  assert.deepEqual(got(h), [], 'nothing passes the queue of the start')
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['one', 'two', 'three'])
  for (const n of [10, 11, 12]) assert.equal(row(s, n)?.state, 'handed')
})

test('two sessions in one folder each get only their own messages', async () => {
  const s = newStore()
  const h = await run(s)
  const a = await connect(h, 4242)
  const b = await connect(h, 4343)
  assert.notEqual(a.name, b.name)
  h.away.add(String(a.key))
  h.away.add(String(b.key))
  await to(h, 'for a', 10, a.name)
  await to(h, 'for b', 11, b.name)
  await to(h, 'more for a', 12, a.name)
  await back(h, b)
  assert.deepEqual(h.agent.sent.map(x => [String(x.key), x.content]), [[String(b.key), 'for b']])
  assert.equal(row(s, 10)?.state, 'waiting')
  await back(h, a)
  assert.deepEqual(h.agent.sent.map(x => [String(x.key), x.content]), [[String(b.key), 'for b'], [String(a.key), 'for a'], [String(a.key), 'more for a']])
})

test('a session with other rights is never given a waiting message', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  ses.startedWith = { profile: 'claude', readOnly: true }
  h.away.add(String(ses.key))
  await to(h, 'read only please', 10)
  assert.deepEqual(row(s, 10)?.target?.start, { profile: 'claude', readOnly: true })
  // The same process comes back, but it has write rights now.
  ses.startedWith = { profile: 'claude', readOnly: false }
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'not-connected')
  // With the rights it was meant for, it goes.
  ses.startedWith = { profile: 'claude', readOnly: true }
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['read only please'])
})

test('a voice note for a session that is not connected is transcribed once, and its transcript arrives when the session connects', async () => {
  const s = newStore()
  let transcribed = 0
  const h = await run(s, 'keep', { transcribe: async () => { transcribed++; return `to ${NAME}: spoken words` }, close: () => {} })
  const root = mkdtempSync(join(tmpdir(), 'keep-'))
  h.store.inboxPath = (name: string) => join(root, name)
  ;(h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }).download = async (_ref, dest) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, 'audio')
  }
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  assert.equal(transcribed, 1)
  assert.equal(row(s, 10)?.reason, 'not-connected', JSON.stringify(h.chat.texts()))
  assert.match(row(s, 10)?.prepared?.body ?? '', /spoken words/)
  await back(h, ses)
  assert.equal(transcribed, 1, 'not transcribed again')
  assert.equal(got(h).length, 1)
  assert.match(got(h)[0] ?? '', /spoken words/)
})

test('a message that waits over 10 minutes gets Send now / Drop once and does not go by itself', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'hello', 10)
  await pass(h, 9 * MIN)
  assert.equal(said(h, 'still not connected'), 0, 'no buttons before 10 minutes')
  await pass(h, AUTO_DELIVER_MS - 9 * MIN + SWEEP_MS)
  assert.equal(said(h, 'still not connected'), 1)
  assert.equal(buttons(h, 'still not connected').length, 2)
  await pass(h, 5 * SWEEP_MS)
  assert.equal(said(h, 'still not connected'), 1, 'asked once')
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'it waits for the tap')
  assert.equal(row(s, 10)?.state, 'waiting')
})

test('Send now while the session is away, then the session connects: delivered once, however late', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'hello', 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const [sendNow] = buttons(h, 'still not connected')
  assert.match(sendNow ?? '', /^lt:[0-9a-f]{12}:s$/)
  await h.chat.callback({ pressId: 'p1', data: sendNow ?? '', message: 0, from: h.router.ownerId })
  await pass(h, 1000)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'not-connected')
  assert.equal(row(s, 10)?.lateOk, true)
  assert.equal(said(h, 'Send it again'), 0, 'it is not refused')
  await pass(h, 30 * MIN)
  await back(h, ses)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
})

test('the router is locked when the session connects: the message is not delivered and not lost, and it goes on after the unlock', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'hello', 10)
  setLocked(h.router, true, 'test')
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'not-connected')
  setLocked(h.router, false, 'test')
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
})

test('a kept message survives a restart: no buttons at the start, and it arrives once when its session registers', async () => {
  const s = newStore()
  const first = await run(s)
  const ses = await connect(first)
  first.away.add(String(ses.key))
  await to(first, 'hello', 10)

  const h = await run(s)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.sent.filter(m => (m.opts?.rows ?? []).length > 0).length, 0, `no buttons within 10 minutes: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(row(s, 10)?.reason, 'not-connected')
  await connect(h)
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
})

test('a message dropped by its button while it waits is not handed over', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await to(h, 'hello', 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const drop = buttons(h, 'still not connected')[1] ?? ''
  await h.chat.callback({ pressId: 'p1', data: drop, message: 0, from: h.router.ownerId })
  await back(h, ses)
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'dropped')
})

test('Send now while a session with other rights is connected: nothing is sent there by itself, and the owner gets the route buttons', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  ses.startedWith = { profile: 'claude', readOnly: true }
  h.away.add(String(ses.key))
  await to(h, 'read only please', 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const [sendNow] = buttons(h, 'still not connected')
  // The same process is back with write rights.
  ses.startedWith = { profile: 'claude', readOnly: false }
  await back(h, ses)
  await h.chat.callback({ pressId: 'p1', data: sendNow ?? '', message: 0, from: h.router.ownerId })
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'needs-choice')
  assert.equal(said(h, 'Send it again'), 0, 'it is not refused')
  const rows = buttons(h, 'Which one?')
  assert.ok(rows.some(d => d.startsWith('rt:s:')), 'the session can be picked')
  // Dropped by the button under them: it ends there.
  await h.chat.callback({ pressId: 'p2', data: rows.find(d => d.startsWith('lt:')) ?? '', message: 0, from: h.router.ownerId })
  assert.equal(row(s, 10)?.state, 'dropped')
})

test('an edit that cannot be handed over is not said to be kept: it has no row that waits', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  await to(h, 'first text', 10)
  assert.deepEqual(got(h), ['first text'])
  h.agent.sendToSession = () => false
  await h.chat.inbound(textFrom('final text', { kind: 'edited', messageId: tgMsg(10) }))
  assert.equal(said(h, 'I keep your message'), 0)
  assert.equal(said(h, OLD), 1)
  assert.equal(s.open().filter(r => r.state === 'waiting').length, 0, 'nothing waits')
})

for (const mode of ['shadow', 'on'] as const) {
  test(`with inbox "${mode}" a message for a session that is not connected is refused with the old text and ends as failed`, async () => {
    const s = newStore()
    const h = await run(s, mode)
    const ses = await connect(h)
    h.away.add(String(ses.key))
    await to(h, 'hello', 10)
    assert.equal(said(h, OLD), 1)
    assert.equal(said(h, 'I keep your message'), 0)
    assert.deepEqual(h.chat.reactions, [])
    assert.ok(h.audit.events.some(e => e.event === 'inbound_outcome' && e.outcome === 'failed'))
    assert.notEqual(row(s, 10)?.state, 'waiting')
    await back(h, ses)
    await pass(h, AUTO_DELIVER_MS + 2 * SWEEP_MS)
    assert.deepEqual(got(h), [], 'nothing is sent later')
    assert.equal(h.chat.sent.filter(m => (m.opts?.rows ?? []).length > 0).length, 0, 'no buttons')
  })
}
