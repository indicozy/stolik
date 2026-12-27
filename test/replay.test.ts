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
import { FakeConn, FakeStore, flush, harness, textFrom, writeDownload } from './helpers/fakes.ts'
import { SqliteStore } from '../src/adapters/store-sqlite.ts'
import { sandboxPaths } from './helpers/store-contract.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PROJ = `${process.env.HOME ?? '/home'}/proj-replay`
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

// One run of the router on the store. `late` moves its clock on, as if the stop had lasted that long. `before` changes the
// fake chat or router before the start.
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

test('Run again on a cut-off /close <session> closes that session once, and no session gets the text', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  const name = first.router.registry.list()[0]?.name ?? ''
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom(`/close ${name}`, { messageId: tgMsg(10) }))
  await flush()
  const id = row(s, 10)?.id ?? 0
  s.setStep(id, 'command:/close', 0)
  s.patch(id, { target: { agent: 'claude', name, cwd: PROJ, backendSessionId: null, spawnToken: null, key: null } }, 0)
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = h.chat.sent.find((m) => m.text.includes('may or may not have run'))
  assert.ok(notice, 'the owner is asked to check')
  const again = notice.opts?.rows?.[0]?.[0]
  assert.equal(again?.text, 'Run again')
  await h.chat.callback({ pressId: 'p1', data: again?.data ?? '', message: notice.id, from: h.router.ownerId })
  await pass(h, 2000)
  assert.equal(h.platform.signals.filter((x) => x.pid === 4242).length, 1, 'the session is closed once')
  assert.equal(got(h).filter((c) => c.includes('/close')).length, 0, 'no session gets /close as text')
  assert.equal(row(s, 10)?.state, 'done')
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
  // The fake's download takes no arguments in its type; this one takes the file reference and destination.
  h.chat.download = (async (ref: string, dest: string) => {
    downloads++
    await writeDownload(ref, dest)
    h.router.locked = true
  }) as () => Promise<void>
  await connect(h, { spawnToken: 'tok' })
  await pass(h, 3000)
  for (let i = 0; i < 50 && s.open().length > 0; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(downloads, 1)
  assert.deepEqual(got(h), [])
  assert.equal(s.open().length, 0)
})

const HOUR = 60 * MIN
const gapLines = (h: H): string[] => h.chat.sent.map((m) => m.text).filter((t) => t.includes('did not write its messages'))
const gapRows = (h: H): string[] => h.chat.sent.map((m) => m.text).filter((t) => t.startsWith('Another version of stolik ran in between. Nothing'))

test('a plain crash is no gap: the open message is handled, and nothing is said about another version', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(gapLines(h).length, 0)
  assert.equal(gapRows(h).length, 0)
})

test('a trace with no row is a gap: nothing is sent by itself, and the owner is told once', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  // The other build handled a message and wrote no row for it.
  tracesOf(s).recordTrace({ messageId: tgMsg(11), dir: 'in', trace: 'other-build', at: first.clock.now() })
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [])
  assert.equal(gapLines(h).length, 1)
  assert.equal(gapRows(h).length, 1, 'the open message gets its own line, with the gap text')
  assert.equal(row(s, 10)?.askedAt !== null, true)
  const again = await run(s)
  await connect(again)
  await pass(again, SESSIONS_BACK_MS)
  assert.deepEqual(got(again), [])
  assert.equal(gapLines(again).length, 0, 'the owner is not told twice')
  assert.equal(gapRows(again).length, 0)
})

test('the same number in another chat with an old row is still a gap', async () => {
  const s = newStore()
  const first = await run(s, { group: true })
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10), chat: { kind: 'home', id: GROUP, thread: tgThread(100) } }))
  first.clock.advance(HOUR + 5 * MIN)
  void first.chat.inbound(textFrom('new', { messageId: tgMsg(12) }))
  // A DM message with the same number as the group's, handled by a build that wrote no row for it.
  tracesOf(s).recordTrace({ messageId: tgMsg(10), dir: 'in', trace: 'dm-build', at: first.clock.now() })
  const h = await run(s, { group: true, late: first.clock.now() - 1_700_000_000_000 + 2 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [])
  assert.equal(gapLines(h).length, 1)
})

test('a row of the same number from the hour before is not a gap for the trace of that message', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  first.clock.advance(30 * MIN)
  void first.chat.inbound(textFrom('again', { messageId: tgMsg(12) }))
  tracesOf(s).recordTrace({ messageId: tgMsg(10), dir: 'in', trace: 'same-build', at: first.clock.now() })
  const h = await run(s, { late: 30 * MIN + 2 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(gapLines(h).length, 0)
  // The old 'hello' is 32 minutes late: it is said, not sent. Only 'again' goes on.
  assert.deepEqual(got(h), ['again'])
})

test('an addon-made message has a row and no inbound trace: no gap', async () => {
  const s = newStore()
  const first = await run(s)
  first.intake.intake({ kind: 'message', intakeKey: 'int:addon:55:x', inbound: textFrom('from addon', { messageId: tgMsg(55) }), albumKey: null })
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(gapLines(h).length, 0)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('did not write')).length, 0)
})

test('an edit is a row with the message id: its trace is no gap', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(30) }))
  first.intake.intake({ kind: 'edit', intakeKey: 'edit:30', inbound: textFrom('hello again', { messageId: tgMsg(30) }), albumKey: null })
  tracesOf(s).recordTrace({ messageId: tgMsg(30), dir: 'in', trace: 'edit', at: first.clock.now() })
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(gapLines(h).length, 0)
})

test('an update sent again after a crash is no gap', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(40) }))
  const h = await run(s, { late: 5 * MIN })
  await connect(h)
  await h.chat.inbound(textFrom('hello', { messageId: tgMsg(40) }))
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), ['hello'])
  const third = await run(s, { late: 6 * MIN })
  await connect(third)
  await pass(third, SESSIONS_BACK_MS)
  assert.equal(gapLines(third).length, 0)
  assert.deepEqual(got(third), [])
})

test('a notice that failed is told at the next start', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  const failing = await run(s, { late: 11 * MIN, before: (h) => { h.chat.sendText = async () => { throw new Error('chat down') } } })
  await pass(failing, SESSIONS_BACK_MS)
  assert.equal(row(s, 10)?.askedAt, null, 'a notice that did not go out is not marked as told')
  const h = await run(s, { late: 11 * MIN })
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('more than 10 minutes old')).length, 1)
  assert.notEqual(row(s, 10)?.askedAt, null)
})

test('a store opened and closed next to a messages.db leaves messages.db and its -wal and -shm byte-identical', () => {
  const box = sandboxPaths('sidecar')
  try {
    mkdirSync(box.paths.stateDir, { recursive: true })
    const files = ['messages.db', 'messages.db-wal', 'messages.db-shm'].map((f) => join(box.paths.stateDir, f))
    files.forEach((f, i) => writeFileSync(f, Buffer.from(`sidecar file ${i}`)))
    const before = files.map((f) => readFileSync(f))
    new SqliteStore(box.paths).close()
    assert.deepEqual(files.map((f) => readFileSync(f)), before)
  } finally {
    box.cleanup()
  }
})

test('a row cut off in the delivery, and a trace with no row of another version: nothing is delivered by itself, and the owner is told it may have arrived already', async () => {
  const s = newStore()
  await cutDelivery(s)
  // Another version handled a message in between, and wrote no row for it.
  tracesOf(s).recordTrace({ messageId: tgMsg(11), dir: 'in', trace: 'other-build', at: (row(s, 10)?.receivedAt ?? 0) + 1000 })
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.deepEqual(got(h), [], 'nothing is delivered by itself')
  assert.equal(h.chat.sent.filter((m) => m.text.includes('ran in between. This may have arrived already')).length, 1, 'the open message gets its own line, with the gap text')
  assert.equal(row(s, 10)?.state, 'waiting', 'the row stays open for the owner')
})

const pressOn = (h: H, data: string, message: ReturnType<typeof tgMsg>, pressId: string) =>
  h.chat.callback({ pressId, data, message, from: h.router.ownerId })
function addonsOf(general: () => Promise<unknown>, reply: () => Promise<boolean>) {
  return { start: async () => {}, stop: async () => {}, list: () => [], general, reply }
}
const buttonData = (text: string, rows: Array<Array<{ text: string; data: string }>> | undefined): string =>
  rows?.flat().find((b) => b.text === text)?.data ?? ''

// The notice that asks the owner, and its keyboard rows.
function askedNotice(h: H, words: string) {
  return h.chat.sent.find((m) => m.text.includes(words))
}

test('a choice that ends in a read-only start stays a read-only start: after a crash during it, Retry gives the one read-only start', async () => {
  const s = newStore()
  const first = await run(s)
  await first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  await flush()
  assert.equal(row(s, 10)?.reason, 'needs-choice')
  const ask = first.chat.sent.at(-1)
  assert.ok(ask)
  await pressOn(first, buttonData('New…', ask.opts?.rows), ask.id, 'c1')
  await flush()
  // New… edits the same message, so the picker is the last edit of it.
  const picker = first.chat.rowEdits.at(-1)
  assert.ok(picker)
  await pressOn(first, buttonData('👁', picker.rows), ask.id, 'c2')
  await flush()
  assert.equal(row(s, 10)?.reason, 'starting', 'the read-only start is kept as the start')
  // The start is cut off: the session never registers.
  const h = await run(s)
  await pass(h, 95_000)
  assert.equal(row(s, 10)?.reason, 'start-failed')
  assert.equal(row(s, 10)?.target?.start?.readOnly, true, 'the start is still read-only')
  const notice = askedNotice(h, 'did not connect after the restart')
  assert.ok(notice)
  await pressOn(h, buttonData('Retry', notice.opts?.rows), notice.id, 'c3')
  await flush()
  await connect(h, { claudePid: 777, spawnToken: row(s, 10)?.spawnToken })
  await pass(h, 3000)
  const starts = [...first.agent.startedSessions, ...h.agent.startedSessions]
  assert.ok(starts.length > 0)
  assert.ok(starts.every((x) => x.extra.includes('plan')), 'every start is read-only')
  assert.equal(got(h).filter((c) => c.includes('hello')).length, 1, 'the message goes to one session, once')
})

test('a plain message an addon was asked about is asked again after a restart: it declines, and the message reaches the session once', async () => {
  const s = newStore()
  let asked = 0
  // The router is stopped while the addon is still asked (its answer never comes).
  const first = await run(s, { before: (h) => { Object.assign(h.router, { addons: addonsOf(async () => { asked++; return never }, async () => false) }) } })
  void first.chat.inbound(textFrom('hello there', { messageId: tgMsg(10) }))
  await flush()
  assert.equal(asked, 1)
  const h = await run(s, { before: (h) => { Object.assign(h.router, { addons: addonsOf(async () => { asked++; return null }, async () => false) }) } })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(asked, 2, 'the addon is asked again')
  assert.equal(got(h).filter((c) => c.includes('hello there')).length, 1, 'the message reaches the session once')
  // The only button is the undo of the routed message ("wrong one?"); the owner is asked nothing.
  const asks = h.chat.sent.filter((m) => m.opts?.rows !== undefined)
  assert.ok(asks.every((m) => (m.opts?.rows ?? []).flat().every((b) => b.text === '↩ wrong one?')), 'the owner is asked nothing')
})

test('a replay of a row older than an hour records no new trace: a restart with a young open message has no gap', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('old', { messageId: tgMsg(10) }))
  await flush()
  const h = await run(s, { late: 61 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const notice = askedNotice(h, 'more than 10 minutes old')
  assert.ok(notice)
  await pressOn(h, notice.opts?.rows?.[0]?.[0]?.data ?? '', notice.id, 'r1')
  await flush()
  assert.equal(got(h).filter((c) => c.includes('old')).length, 1)
  h.chat.onInbound(() => never)
  void h.chat.inbound(textFrom('young', { messageId: tgMsg(11) }))
  await flush()
  const again = await run(s)
  await connect(again)
  await pass(again, SESSIONS_BACK_MS)
  assert.equal(gapLines(again).length, 0, 'no gap is told')
})

test('a locked router says the lock to a replayed message every time', async () => {
  const s = newStore()
  await cutDelivery(s)
  const h = await run(s)
  // The lock is set after start, which loads it from the store.
  h.router.locked = true
  h.router.lockNotified = true
  await connect(h)
  await pass(h, 3000)
  assert.equal(h.chat.sent.filter((m) => m.text.includes('locked')).length, 1, 'the lock is said under the message')
  assert.equal(s.open().length, 0)
})

test('a received message replayed while the router is locked gets the lock text once, as a reply to it, and its row ends', async () => {
  const s = newStore()
  const first = await run(s)
  first.chat.onInbound(() => never)
  void first.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  assert.equal(row(s, 10)?.state, 'received')

  const h = await run(s)
  h.router.locked = true
  h.router.lockNotified = true
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  const said = h.chat.sent.filter((m) => m.text.includes('locked'))
  assert.equal(said.length, 1, 'the lock is said once')
  assert.equal(said[0]?.opts?.replyTo, tgMsg(10), 'it is a reply to the message')
  assert.deepEqual(got(h), [], 'nothing goes to a session')
  assert.equal(row(s, 10)?.state, 'refused')
  assert.equal(s.open().length, 0)
})

for (const step of ['command:answer', 'command:/allow', 'command:/deny']) {
  test(`a cut-off answer to a question (${step}) is not sent again: the owner is told to look at the session`, async () => {
    const s = newStore()
    const first = await run(s)
    const m = textFrom('yes', { messageId: tgMsg(10) })
    first.intake.intake({ kind: 'message', intakeKey: 'k', inbound: m, albumKey: null })
    first.intake.noteStep(['k'], step)
    const h = await run(s)
    await pass(h, SESSIONS_BACK_MS)
    const said = h.chat.sent.find((x) => x.text.includes('A restart cut off your answer to a question'))
    assert.ok(said, 'the owner is told')
    assert.equal(said.opts?.rows?.flat().length ?? 0, 0, 'no buttons')
    assert.deepEqual(got(h), [], 'nothing goes to a session')
    assert.equal(s.open().length, 0, 'the row ends after the notice')
  })
}
