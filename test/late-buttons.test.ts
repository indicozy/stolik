// The buttons under a message a restart left to the owner (handlers/late.ts): Send now, Run again or Retry, and Drop. A tap
// is taken once, and a tap on a button that is no longer live changes nothing.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { KeyedSerial } from '../src/adapters/chat/telegram.ts'
import type { ButtonPress, ChatId, MessageId } from '../src/brain/chat-types.ts'
import { ASK_EXPIRE_MS, next } from '../src/brain/inbox.ts'
import type { MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SAME_SESSION_MS, SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { FakeAgent, FakeConn, FakeStore, flush, harness, textFrom, writeDownload } from './helpers/fakes.ts'

const PROJ = `${process.env.HOME ?? '/home'}/proj-late`
const GROUP = tgChat(-1001234567890)
const MIN = 60_000
const never = new Promise<never>(() => {})

type H = Awaited<ReturnType<typeof run>>

function newStore(): MessagesStore {
  return openMessages(':memory:', { next })
}

// The trace map of a store: a run is a new router, but its traces stay in the state folder.
const traceStores = new WeakMap<MessagesStore, FakeStore>()
function tracesOf(s: MessagesStore): FakeStore {
  let t = traceStores.get(s)
  if (!t) {
    t = new FakeStore()
    traceStores.set(s, t)
  }
  return t
}

// One run of the router on the store. `late` moves its clock on, as if the stop had lasted that long.
async function run(s: MessagesStore, opts: { mode?: IntakeMode; late?: number; group?: boolean; before?: (h: ReturnType<typeof harness>) => void } = {}) {
  let now = (): number => 0
  const intake = makeIntake(s, { now: () => now(), log: () => {}, notice: () => {}, alert: () => {}, fatal: () => {} }, opts.mode ?? 'on')
  const h = harness({ intake, groupId: opts.group ? GROUP : null, store: tracesOf(s) })
  opts.before?.(h)
  now = () => h.clock.now()
  h.clock.advance(opts.late ?? 0)
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  // The real chat hands every inbound message to one queue per chat and topic (telegram.ts receive); the fake chat would not.
  const serial = new KeyedSerial()
  const onInbound = h.chat.onInbound.bind(h.chat)
  h.chat.onInbound = fn => onInbound(m => serial.run(`${m.chat.id}|${m.chat.thread ?? ''}`, () => fn(m)))
  await h.router.start()
  await flush()
  return { ...h, intake }
}

async function connect(h: H, extra: Record<string, unknown> = {}): Promise<void> {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ, ...extra })
  await flush()
}

async function pass(h: H, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}

const row = (s: MessagesStore, n: number) => s.byMessage('' as ChatId, tgMsg(n)) ?? s.byMessage(GROUP, tgMsg(n))
const got = (h: H): string[] => h.agent.sent.map((x) => x.content)

// The notice that asks the owner, and its keyboard rows.
function askedNotice(h: H, words: string) {
  return h.chat.sent.find((m) => m.text.includes(words))
}

function tap(h: H, data: string, messageId: MessageId, pressId: string, chat?: ButtonPress['chat']): Promise<void> {
  return h.chat.callback({ pressId, data, message: messageId, from: h.router.ownerId, chat })
}

test('Send now on a stale message delivers it once, and a second tap does nothing', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  const rows = notice.opts?.rows ?? []
  const send = rows[0]?.[0]?.data ?? ''
  assert.match(send, /^lt:[0-9a-f]{12}:s$/)
  assert.equal(rows[0]?.[0]?.text, 'Send now')
  await tap(h, send, notice.id, 'p1')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1)
  await tap(h, send, notice.id, 'p2')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'a second tap sends nothing')
})

test('Drop delivers nothing, and a tap after it changes nothing', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice)
  const drop = notice.opts?.rows?.[0]?.[1]?.data ?? ''
  assert.match(drop, /^lt:[0-9a-f]{12}:d$/)
  await tap(h, drop, notice.id, 'p3')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0)
  assert.ok(h.chat.rowEdits.some((e) => e.text.includes('→ Dropped')), 'the notice says it was dropped')
  await tap(h, drop, notice.id, 'p4')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0)
})

test('a start that never connects is offered Retry, and Retry marks the notice', async () => {
  const s = newStore()
  const first = await run(s, { group: true })
  await connect(first)
  await first.chat.inbound(textFrom('/new fix it', { messageId: tgMsg(60), chat: { kind: 'home', id: GROUP, thread: tgThread(100) } }))
  await flush()
  const h = await run(s, { group: true })
  await pass(h, 95_000)
  const notice = askedNotice(h, 'did not connect after the restart')
  assert.ok(notice, 'the owner is told')
  const retry = notice.opts?.rows?.[0]?.[0]
  assert.equal(retry?.text, 'Retry')
  await tap(h, retry?.data ?? '', notice.id, 'p5', { kind: 'home', id: GROUP, thread: tgThread(100) })
  await flush()
  assert.ok(h.chat.rowEdits.some((e) => e.text.includes('→ Sent on')), 'the notice is marked as gone on')
})

test('a send-on that fails in the hand-over is said under the message, and the owner is asked to send it again', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  const name = h.router.registry.list()[0]?.name ?? ''
  await pass(h, SESSIONS_BACK_MS)
  const id = row(s, 10)?.id ?? 0
  // The row names the session it was given to, by its key (a row with no key matches no session now).
  s.patch(id, { target: { agent: 'claude', name, cwd: PROJ, backendSessionId: null, spawnToken: null, key: String(h.router.registry.list()[0]?.key) } }, h.clock.now())
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  const send = notice.opts?.rows?.[0]?.[0]?.data ?? ''
  h.agent.sendToSession = () => { throw new Error('boom') }
  await tap(h, send, notice.id, 'p7')
  await flush()
  const said = h.chat.sent.filter((m) => m.text.includes('could not be sent on'))
  assert.equal(said.length, 1, 'the failure is said once')
  assert.equal(said[0]?.text, 'This could not be sent on: boom. Send it again.')
})

test('the keyboard of a live late button survives a second restart, and a tap after it delivers once', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const notes = await run(s, { late: 11 * MIN })
  await pass(notes, SESSIONS_BACK_MS)
  const notice = askedNotice(notes, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  // The chat's live list, as the router saves it when the keyboard is shown.
  tracesOf(s).liveButtons = JSON.stringify([{ messageId: notice.id, dm: notice.chat === 'dm' }])
  const h = await run(s)
  assert.deepEqual(h.chat.clearedKeyboards.filter((c) => c.messageId === notice.id), [], 'not cleared at the restart')
  assert.deepEqual(JSON.parse(tracesOf(s).liveButtons).map((x: { messageId: unknown }) => x.messageId), [notice.id], 'still in the saved list')
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const send = notice.opts?.rows?.[0]?.[0]?.data ?? ''
  await tap(h, send, notice.id, 'p8')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'delivered once')
  assert.deepEqual(h.chat.clearedKeyboards.filter((c) => c.messageId === notice.id), [], 'the keyboard is never cleared by the restart')
})

test('a late button whose message waited 24 hours is ended with one line, and a later tap changes nothing', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  const send = notice.opts?.rows?.[0]?.[0]?.data ?? ''
  const ended = () => h.chat.sent.filter((m) => m.text === 'Not sent: nobody chose within 24 hours.')
  const asked = row(s, 10)?.askedAt ?? 0
  h.clock.advance(asked + ASK_EXPIRE_MS - MIN - h.clock.now())
  await flush()
  assert.equal(ended().length, 0, 'nothing at 23 hours')
  assert.equal(row(s, 10)?.state, 'waiting')
  h.clock.advance(MIN)
  await flush()
  assert.equal(ended().length, 1, 'one line at 24 hours')
  assert.equal(row(s, 10)?.state, 'expired')
  assert.ok(h.chat.keyboards.some((k) => k.messageId === notice.id && k.rows.length === 0), 'the keyboard is off')
  h.clock.advance(MIN)
  await flush()
  assert.equal(ended().length, 1, 'the line is said once')
  const sent = h.chat.sent.length
  const edits = h.chat.rowEdits.length
  const delivered = got(h).length
  await tap(h, send, notice.id, 'p9')
  await flush()
  assert.equal(h.chat.sent.length, sent, 'a later tap sends nothing')
  assert.equal(h.chat.rowEdits.length, edits, 'a later tap edits nothing')
  assert.equal(got(h).length, delivered, 'a later tap delivers nothing')
})

// What the owner is told when the session a message was for is gone and its rights are not known.
const GONE = "The session this was for is gone, and I don't know which rights it had. Send it again to start a new one."

// Every start the fake agent gets, with its StartSpec (not only its argv).
function recording(): { specs: Array<Parameters<FakeAgent['startSession']>[0]>; before: (h: ReturnType<typeof harness>) => void } {
  const specs: Array<Parameters<FakeAgent['startSession']>[0]> = []
  return {
    specs,
    before: (h) => {
      const start = h.agent.startSession.bind(h.agent)
      h.agent.startSession = async (spec) => {
        specs.push(spec)
        return start(spec)
      }
    },
  }
}

// Sets the session a message was meant for, as the store keeps it across a restart. `start` is left out when undefined.
function meantFor(s: MessagesStore, n: number, start: { profile: string; readOnly: boolean } | undefined, now: number): void {
  const r = row(s, n)
  assert.ok(r, 'the row exists')
  const target = { agent: 'claude' as const, name: 'proj-late', cwd: PROJ, backendSessionId: null, spawnToken: null, key: null, ...(start ? { start } : {}) }
  s.patch(r.id, { target }, now)
}

// An old message with no session to go to: the owner is asked, and the tap is returned.
async function askedAbout(s: MessagesStore, n: number, start: { profile: string; readOnly: boolean } | undefined, late: number) {
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(n) }))
  await flush()
  meantFor(s, n, start, first.clock.now())
  return late
}

test('Send now for a message meant for a read-only session starts a read-only one', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const rec = recording()
  const h = await run(s, { late: 11 * MIN, before: rec.before })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa1')
  await flush()
  assert.equal(rec.specs.length, 1, 'one start')
  assert.equal(rec.specs[0]?.readOnly, true, 'the start is read-only')
  assert.deepEqual(h.agent.startedSessions[0]?.extra, ['--permission-mode', 'plan'], 'the argv is plan mode')
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'nothing is sent before the session connects')
})

test('a message meant for a read-only session is not given to a connected session with other rights', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  // A session of this folder that the router did not start with read-only rights.
  await connect(h, { claudePid: 4242 })
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa2')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the message is not delivered')
})

test('a message whose row has no start starts nothing and says the session is gone', async () => {
  const s = newStore()
  await askedAbout(s, 10, undefined, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa3')
  await flush()
  assert.equal(h.agent.startedSessions.length, 0, 'no start')
  assert.ok(h.chat.sent.some((m) => m.text === GONE), 'the owner is told')
  assert.equal(row(s, 10)?.state, 'refused', 'the message is refused')
})

test('a message whose profile no longer exists starts nothing', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'no-such-profile', readOnly: false }, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa4')
  await flush()
  assert.equal(h.agent.startedSessions.length, 0, 'no start')
  assert.ok(h.chat.sent.some((m) => m.text === GONE), 'the owner is told')
})

test('another session in the same folder does not get a message meant for a session that is gone', async () => {
  const s = newStore()
  await askedAbout(s, 10, undefined, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await connect(h, { claudePid: 4242 })
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa5')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the one session in the folder gets nothing')
})

test('Retry on a start that never connected starts one read-only session, and gives it the message once', async () => {
  const s = newStore()
  const first = await run(s, { group: true })
  await connect(first)
  await first.chat.inbound(textFrom('/new fix it', { messageId: tgMsg(60), chat: { kind: 'home', id: GROUP, thread: tgThread(100) } }))
  await flush()
  meantFor(s, 60, { profile: 'claude', readOnly: true }, first.clock.now())
  const rec = recording()
  const h = await run(s, { group: true, before: rec.before })
  await pass(h, 95_000)
  const notice = askedNotice(h, 'did not connect after the restart')
  assert.ok(notice, 'the owner is told')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa6', { kind: 'home', id: GROUP, thread: tgThread(100) })
  await flush()
  assert.equal(rec.specs.length, 1, 'exactly one start')
  assert.equal(rec.specs[0]?.readOnly, true, 'the start is read-only')
  assert.equal(rec.specs[0]?.dir, PROJ, 'in the same folder')
  const token = rec.specs[0]?.spawnToken ?? ''
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ, spawnToken: token })
  await flush()
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(got(h).filter((c) => c.includes('fix it')).length, 1, 'the message is given once')
  assert.equal(rec.specs.length, 1, 'still one start')
})

test('a tap while the router is locked delivers nothing, and the same tap works after the unlock', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  const send = notice.opts?.rows?.[0]?.[0]?.data ?? ''
  h.router.locked = true
  await tap(h, send, notice.id, 'pl1')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'nothing is delivered while locked')
  assert.equal(row(s, 10)?.state, 'waiting', 'the message still waits')
  h.router.locked = false
  await tap(h, send, notice.id, 'pl2')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'delivered once after the unlock')
})

test('a read-only session that survived a router restart gets the message once, and nothing is started', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const rec = recording()
  const h = await run(s, { late: 11 * MIN, before: rec.before })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  // The same process registers again after the restart: its start is not known to the new router.
  await connect(h, { claudePid: 4242 })
  const sess = h.router.registry.list()[0]
  assert.ok(sess, 'the session is registered')
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, key: String(sess.key) } }, h.clock.now())
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa7')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'delivered to the session once')
  assert.equal(rec.specs.length, 0, 'nothing is started')
  assert.equal(row(s, 10)?.state, 'handed', 'the row is settled')
})

test('the same conversation resumed with full rights under another key is not given the message', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  // The conversation was resumed in another process with full rights, so it has other rights than the message was meant for.
  await connect(h, { claudePid: 4343 })
  const sess = h.router.registry.list()[0]
  assert.ok(sess, 'the session is registered')
  sess.backendSessionId = 'conv-1'
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, key: 'an-old-key', backendSessionId: 'conv-1' } }, h.clock.now())
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa8')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the message is not delivered')
  assert.equal(row(s, 10)?.state, 'refused', 'the message is refused')
})

test('the same conversation under another key is not given the message when neither rights is known', async () => {
  const s = newStore()
  await askedAbout(s, 10, undefined, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await connect(h, { claudePid: 4343 })
  const sess = h.router.registry.list()[0]
  assert.ok(sess, 'the session is registered')
  sess.backendSessionId = 'conv-2'
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, key: 'an-old-key', backendSessionId: 'conv-2' } }, h.clock.now())
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pa9')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the message is not delivered')
  assert.equal(h.agent.startedSessions.length, 0, 'no start')
})

const OTHER_STARTING_TEXT = 'Another session is starting in this folder with other rights. Send it again when it is ready.'

test('a session matched by its folder key, with rights unknown, does not get a message meant for a read-only session', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  // A session with no process: its key is the folder, and the router did not start it, so its rights are unknown.
  await connect(h, { claudePid: null })
  const sess = h.router.registry.list()[0]
  assert.ok(sess, 'the session is registered')
  assert.equal(String(sess.key), `cwd:${PROJ}`, 'the key is the folder')
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, key: String(sess.key) } }, h.clock.now())
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pf1')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the message is not delivered')
})

test('Retry on a read-only start that failed, then a crash right after the claim: one read-only start in the folder, and the text is handed over once', async () => {
  const s = newStore()
  const topic = { kind: 'home' as const, id: GROUP, thread: tgThread(100) }
  const first = await run(s, { group: true })
  await connect(first)
  await first.chat.inbound(textFrom('/new fix it', { messageId: tgMsg(60), chat: topic }))
  await flush()
  meantFor(s, 60, { profile: 'claude', readOnly: true }, first.clock.now())
  // The claim of Retry is written, and the router dies before the message goes on.
  const crashed = await run(s, { group: true })
  await pass(crashed, 95_000)
  const notice = askedNotice(crashed, 'did not connect after the restart')
  assert.ok(notice, 'the owner is told')
  crashed.chat.requeue = () => {}
  await tap(crashed, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pg1', topic)
  await flush()
  assert.equal(crashed.agent.startedSessions.length, 0, 'nothing is started before the crash')
  const rec = recording()
  const h = await run(s, { group: true, before: rec.before })
  await pass(h, SESSIONS_BACK_MS + 5000)
  assert.equal(rec.specs.length, 1, 'exactly one start')
  assert.equal(rec.specs[0]?.readOnly, true, 'the start is read-only')
  assert.equal(rec.specs[0]?.dir, PROJ, 'in the same folder')
  const token = rec.specs[0]?.spawnToken ?? ''
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ, spawnToken: token })
  await flush()
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(got(h).filter((c) => c.includes('fix it')).length, 1, 'the text is handed over once')
  assert.equal(rec.specs.length, 1, 'still one start')
})

test('a stale message for a connected session, a crash right after the claim: handed over once, to that session', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: false }, 11 * MIN)
  const crashed = await run(s, { late: 11 * MIN, before: (hh) => { hh.chat.requeue = () => {} } })
  await pass(crashed, SESSIONS_BACK_MS)
  const notice = askedNotice(crashed, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await tap(crashed, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pg2')
  await flush()
  const h = await run(s, { late: 11 * MIN })
  await connect(h, { claudePid: 4242 })
  const sess = h.router.registry.list()[0]
  assert.ok(sess, 'the session is registered')
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, key: String(sess.key) } }, h.clock.now())
  await pass(h, SESSIONS_BACK_MS + 5000)
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'handed over once, to that session')
})

test('a message for a read-only session is refused while a start with other rights is queued in its folder', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: true }, 11 * MIN)
  const rec = recording()
  const h = await run(s, { late: 11 * MIN, before: rec.before })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await h.chat.inbound(textFrom('new proj-late @claude: fix it', { messageId: tgMsg(60) }))
  await flush()
  assert.equal(rec.specs.length, 1, 'the start with other rights is queued')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pq1')
  await flush()
  assert.ok(h.chat.sent.some((m) => m.text === OTHER_STARTING_TEXT), 'the owner is told')
  assert.equal(rec.specs.length, 1, 'still one start')
  assert.equal(row(s, 10)?.state, 'refused', 'the message is refused')
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(got(h).filter((c) => c.includes('old')).length, 0, 'the message is in no session')
})

test('a message for a start queued with the same rights joins it, both arrive once, and the owner is told the start is still going', async () => {
  const s = newStore()
  await askedAbout(s, 10, { profile: 'claude', readOnly: false }, 11 * MIN)
  const rec = recording()
  const h = await run(s, { late: 11 * MIN, before: rec.before })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await h.chat.inbound(textFrom('new proj-late @claude: fix it', { messageId: tgMsg(60) }))
  await flush()
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pq2')
  await flush()
  assert.equal(rec.specs.length, 1, 'one start')
  assert.ok(h.chat.rowEdits.some((e) => e.messageId === notice.id && e.text.endsWith('→ Sent on')), 'the notice ends with → Sent on')
  assert.ok(h.chat.sent.some((m) => m.text.includes('is still starting')), 'the owner is told the start is still going')
  const token = rec.specs[0]?.spawnToken ?? ''
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ, spawnToken: token })
  await flush()
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1, 'the old message arrives once')
  assert.equal(got(h).filter((c) => c.includes('fix it')).length, 1, 'the new message arrives once')
  assert.equal(rec.specs.length, 1, 'still one start')
})

test('a file held in its download for a read-only session is refused when a start with other rights is queued in its folder, and reaches no session', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('', { messageId: tgMsg(10), kind: 'document', fileRef: 'f1', fileName: 'doc.txt', fileSize: 10 }))
  await flush()
  meantFor(s, 10, { profile: 'claude', readOnly: true }, first.clock.now())
  // The download of the file is held until the test lets it go.
  let release: () => void = () => {}
  const held = new Promise<void>((done) => { release = done })
  const rec = recording()
  const h = await run(s, {
    late: 11 * MIN,
    before: (hh) => {
      rec.before(hh)
      const chat = hh.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }
      chat.download = async (ref: string, dest: string) => {
        await held
        await writeDownload(ref, dest)
      }
    },
  })
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice, 'the owner is asked')
  await tap(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'pq3')
  await flush()
  // Another chat: the real adapter runs a chat's inbound in order, so a message behind the held download would wait for it.
  await h.chat.inbound(textFrom('new proj-late @claude: fix it', { messageId: tgMsg(60), chat: { kind: 'dm', id: 'other' as ChatId, thread: null } }))
  await flush()
  assert.equal(rec.specs.length, 1, 'the full-rights start is queued while the download is held')
  release()
  await pass(h, 2000)
  assert.ok(h.chat.sent.some((m) => m.text === OTHER_STARTING_TEXT), 'the owner is told')
  assert.equal(row(s, 10)?.state, 'refused', 'the file is refused')
  assert.equal(rec.specs.length, 1, 'still one start')
  await connect(h, { claudePid: 4343 })
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(got(h).filter((c) => c.includes('doc')).length, 0, 'the file is in no session')
})

test('a hand-over cut off in the delivery is not given to the same conversation under another process with unknown rights, and the owner is asked once', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  // The hand-over is cut off in the delivery: the router stops there, and the row stays in that step.
  first.agent.sendToSession = () => { throw new Error('stopped here') }
  const noted = first.intake.noteOutcome
  first.intake.noteOutcome = () => {}
  first.intake.settle = () => {}
  await first.chat.inbound(textFrom('do it', { messageId: tgMsg(10) })).catch(() => {})
  assert.ok(noted)
  assert.deepEqual([row(s, 10)?.state, row(s, 10)?.step], ['routed', 'deliver'])
  // The row knows the conversation it was going to.
  const r = row(s, 10)
  assert.ok(r?.target, 'the row has its target')
  s.patch(r.id, { target: { ...r.target, backendSessionId: 'conv-1' } }, first.clock.now())

  // After the restart the same conversation connects under another process, and its rights are not known.
  const h = await run(s)
  await connect(h, { claudePid: 4343 })
  const other = h.router.registry.list()[0]
  assert.ok(other, 'the other process is registered')
  other.backendSessionId = 'conv-1'
  await pass(h, SAME_SESSION_MS - 5000)
  assert.deepEqual(got(h), [], 'not given to the other process while it may still be the one back')
  await pass(h, 10000)
  assert.deepEqual(got(h), [], 'not given to it after the wait either')
  assert.equal(h.chat.sent.filter((m) => m.text.includes('did not come back')).length, 1, 'the owner is asked once')

  const again = await run(s)
  await pass(again, SAME_SESSION_MS + 1000)
  assert.equal(again.chat.sent.filter((m) => m.text.includes('did not come back')).length, 0, 'the owner is not asked twice')
})
