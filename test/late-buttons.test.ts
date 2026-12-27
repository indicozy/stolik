// The buttons under a message a restart left to the owner (handlers/late.ts): Send now, Run again or Retry, and Drop. A tap
// is taken once, and a tap on a button that is no longer live changes nothing.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import type { ButtonPress, ChatId } from '../src/brain/chat-types.ts'
import { ASK_EXPIRE_MS, next } from '../src/brain/inbox.ts'
import type { MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { FakeConn, FakeStore, flush, harness, textFrom } from './helpers/fakes.ts'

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

function tap(h: H, data: string, messageId: number, pressId: string, chat?: ButtonPress['chat']): Promise<void> {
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
  s.patch(id, { target: { agent: 'claude', name, cwd: PROJ, backendSessionId: null, spawnToken: null, key: null } }, h.clock.now())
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
