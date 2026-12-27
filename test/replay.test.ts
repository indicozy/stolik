// A start goes on with what the last run left open. The last run is a router that is stopped dead at an exact point (its
// step never returns and it is not used again); the next one is a new router and a new intake on the same store.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import type { ChatId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { REPEAT_LINE } from '../src/router/deliver.ts'
import { SAME_SESSION_MS, SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { FakeConn, flush, harness, textFrom, writeDownload } from './helpers/fakes.ts'

const PROJ = `${process.env.HOME ?? '/home'}/proj-replay`
const GROUP = tgChat(-1001234567890)
const MIN = 60_000
const never = new Promise<never>(() => {})

type H = Awaited<ReturnType<typeof run>>

function newStore(): MessagesStore {
  return openMessages(':memory:', { next })
}

// One run of the router on the store. `late` moves its clock on, as if the stop had lasted that long.
async function run(s: MessagesStore, opts: { mode?: IntakeMode; late?: number; group?: boolean } = {}) {
  let now = (): number => 0
  const intake = makeIntake(s, { now: () => now(), log: () => {}, notice: () => {}, alert: () => {}, fatal: () => {} }, opts.mode ?? 'on')
  const h = harness({ intake, groupId: opts.group ? GROUP : null })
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

test('a message that was stored and not handled is handled once, and its repeat by the chat app is dropped', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  assert.equal(row(s, 10)?.state, 'received')

  const h = await run(s)
  await connect(h)
  await h.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  assert.deepEqual(got(h), [], 'it waits for the sessions to be back')
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')

  const third = await run(s)
  await connect(third)
  await pass(third, SESSIONS_BACK_MS)
  assert.deepEqual(got(third), [], 'the start after that has nothing to do')
})

// Stops a run in the middle of handing the message over; `arrived` says whether the session got it.
async function cutDelivery(s: MessagesStore): Promise<void> {
  const h = await run(s)
  await connect(h)
  h.agent.sendToSession = () => { throw new Error('stopped here') }
  const noted = h.intake.noteOutcome
  h.intake.noteOutcome = () => {}
  h.intake.settle = () => {}
  await h.chat.inbound(textFrom('do it', { messageId: tgMsg(10) })).catch(() => {})
  assert.ok(noted)
  assert.deepEqual([row(s, 10)?.state, row(s, 10)?.step], ['routed', 'deliver'])
}

test('a cut-off hand-over goes to the same session again, once, with the repeat line', async () => {
  const s = newStore()
  await cutDelivery(s)
  const h = await run(s)
  await pass(h, 2000)
  await connect(h)
  await pass(h, 2000)
  assert.deepEqual(got(h), [`${REPEAT_LINE}\ndo it`])
  assert.deepEqual([row(s, 10)?.state, row(s, 10)?.isRepeat], ['handed', true])
})

test('a cut-off hand-over whose session does not come back is said, once, and goes nowhere else', async () => {
  const s = newStore()
  await cutDelivery(s)
  const h = await run(s)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: `${process.env.HOME ?? '/home'}` })
  await pass(h, SAME_SESSION_MS + 1000)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.sent.filter((m) => m.text.includes('did not come back')).length, 1)
  const again = await run(s)
  await pass(again, SAME_SESSION_MS + 1000)
  assert.equal(again.chat.sent.filter((m) => m.text.includes('restart')).length, 0, 'the owner is not told twice')
})

test('a message older than 10 minutes is not delivered by itself', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  const h = await run(s, { late: 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.sent.filter((m) => m.text.includes('more than 10 minutes old')).length, 1)
})

test('a changing command that was cut off is not run again, and a reading one is', async () => {
  for (const [text, step, runs] of [['/close', 'command:/close', false], ['/list', 'command:/list', true]] as const) {
    const s = newStore()
    const first = await run(s)
    first.chat.onInbound(() => never)
    void first.chat.inbound(textFrom(text, { messageId: tgMsg(10) }))
    s.setStep(row(s, 10)?.id ?? 0, step, 0)
    const h = await run(s)
    const before = h.chat.sent.length
    await pass(h, SESSIONS_BACK_MS)
    const told = h.chat.sent.some((m) => m.text.includes('may or may not have run'))
    assert.equal(told, !runs, `${text}: the owner is asked to check`)
    if (runs) assert.ok(h.chat.sent.length > before && row(s, 10)?.state === 'done', `${text} was answered`)
    else assert.deepEqual([row(s, 10)?.state, row(s, 10)?.reason], ['waiting', 'interrupted'])
  }
})

test('messages for a starting session reach it after a restart, in order, without the /new in front', async () => {
  const s = newStore()
  const first = await run(s, { group: true })
  await connect(first)
  const chat = { kind: 'home' as const, id: GROUP, thread: tgThread(100) }
  await first.chat.inbound(textFrom('/new fix the bug', { messageId: tgMsg(60), chat }))
  await flush()
  await first.chat.inbound(textFrom('/new and the docs', { messageId: tgMsg(61), chat }))
  await flush()
  const token = row(s, 60)?.spawnToken
  assert.ok(token, `the start's token is kept (${row(s, 60)?.state} ${row(s, 60)?.reason})`)
  const waiting = s.bySpawnToken(token ?? '').map((r) => (r.payload as { text: string }).text)

  const h = await run(s, { group: true })
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [], 'nothing goes out before the session is there')
  await connect(h, { claudePid: 777, spawnToken: token })
  await pass(h, 3000)
  assert.deepEqual(got(h), waiting)
  assert.equal(waiting[0], 'fix the bug')
  assert.equal(s.open().length, 0)
})

test('a start that never connects is said', async () => {
  const s = newStore()
  const first = await run(s, { group: true })
  await connect(first)
  await first.chat.inbound(textFrom('/new fix it', { messageId: tgMsg(60), chat: { kind: 'home', id: GROUP, thread: tgThread(100) } }))
  await flush()
  assert.equal(row(s, 60)?.reason, 'starting')
  const h = await run(s, { group: true })
  await pass(h, 95_000)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('did not connect after the restart')).length, 1)
  assert.equal(row(s, 60)?.reason, 'start-failed')
})

test('the files of an album are one message again', async () => {
  const s = newStore()
  const first = await run(s)
  const file = (n: number) => ({ ...textFrom(n === 11 ? 'two shots' : '', { messageId: tgMsg(n) }), kind: 'photo' as const, fileRef: `p${n}`, chat: { kind: 'dm' as const, id: '' as ChatId, thread: null } })
  for (const n of [11, 12]) first.intake.intake({ kind: 'message', intakeKey: `k:${n}`, inbound: file(n), albumKey: 'album' })
  const h = await run(s)
  assert.equal(h.chat.requeued.length, 1)
  assert.deepEqual(h.chat.requeued[0]?.album?.map((i) => i.fileRef), ['p11', 'p12'])
  assert.deepEqual(h.chat.requeued[0]?.intakeKeys, ['k:11', 'k:12'])
  assert.equal(h.chat.requeued[0]?.text, 'two shots')
})

test('a tap that was cut off is never done again', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onButton(() => never)
  const tap = { pressId: 'p1', data: 'x:1', message: tgMsg(5), from: textFrom('').fromId }
  void first.chat.callback(tap)
  const h = await run(s)
  let taps = 0
  h.chat.onButton(async () => { taps++ })
  await h.chat.callback(tap)
  assert.equal(taps, 0)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('button you tapped')).length, 1)
})

test('in shadow nothing is handled again and nothing is said', async () => {
  const s = newStore()
  const first = await run(s, { mode: 'shadow' })
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  const h = await run(s, { mode: 'shadow' })
  h.intake.endOldRows()
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.requeued.length, 0)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('restart')).length, 0)
})

test('a locked router gives a cut-off hand-over to no session', async () => {
  const s = newStore()
  await cutDelivery(s)
  const h = await run(s)
  h.router.locked = true
  await connect(h)
  await pass(h, 3000)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.sent.filter((m) => m.text.includes('locked')).length, 1)
  assert.equal(s.open().length, 0)
})

for (const [name, change] of [
  ['a locked router', (h: H) => { h.router.locked = true }],
  ['a changed owner', (h: H) => { Object.assign(h.router, { ownerId: 'tg:999' }) }],
] as const) {
  test(`${name} gives nothing to a session that was starting`, async () => {
    const s = newStore()
    const first = await run(s, { group: true })
    await connect(first)
    await first.chat.inbound(textFrom('/new fix it', { messageId: tgMsg(60), chat: { kind: 'home', id: GROUP, thread: tgThread(100) } }))
    await flush()
    const token = row(s, 60)?.spawnToken
    assert.ok(token)
    const h = await run(s, { group: true })
    await connect(h, { claudePid: 777, spawnToken: token })
    change(h) // after the register, before the delivery
    await pass(h, 3000)
    assert.deepEqual(got(h), [])
    assert.equal(s.open().length, 0)
  })
}

test('a lock set while the message is being prepared still stops it', async () => {
  const s = newStore()
  const first = await run(s)
  const photo = { ...textFrom('look', { messageId: tgMsg(10) }), kind: 'photo' as const, fileRef: 'p1', chat: { kind: 'dm' as const, id: '' as ChatId, thread: null } }
  first.intake.intake({ kind: 'message', intakeKey: 'k', inbound: photo, albumKey: null })
  first.intake.noteOutcome(['k'], 'queued', { reason: 'session starting', target: { agent: 'claude', name: 'p', cwd: PROJ, backendSessionId: null, spawnToken: 'tok', key: null } })
  const h = await run(s)
  let downloads = 0
  h.chat.download = async (ref: string, dest: string) => {
    downloads++
    await writeDownload(ref, dest)
    h.router.locked = true
  }
  await connect(h, { spawnToken: 'tok' })
  await pass(h, 3000)
  for (let i = 0; i < 50 && s.open().length > 0; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(downloads, 1)
  assert.deepEqual(got(h), [])
  assert.equal(s.open().length, 0)
})
