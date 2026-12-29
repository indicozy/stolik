// Mode "keep", the waits that end by themselves or by the owner (step 6c): the lock, the rate limit, the quota, a hold of
// an addon, an edit of a message that still waits or was handed over, and /pending.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { KeyedSerial } from '../src/adapters/chat/telegram.ts'
import type { ChatId, MessageId, ThreadId } from '../src/brain/chat-types.ts'
import { ASK_EXPIRE_MS, AUTO_DELIVER_MS, next } from '../src/brain/inbox.ts'
import type { InboxRow, MessagesStore } from '../src/brain/messages-types.ts'
import type { Session } from '../src/brain/sessions.ts'
import * as chatCli from '../src/cli/chat.ts'
const pendingText = (chatCli as unknown as { pendingText: (rows: InboxRow[], now: number) => string }).pendingText
import type { AddonInfo, AddonsPort } from '../src/ports.ts'
import { AddonBridge } from '../src/router/addon-bridge.ts'
import { askLocked } from '../src/router/dispatch.ts'
import { HOLD_CAP } from '../src/router/gate.ts'
import { setLocked } from '../src/router/handlers/socket.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { LOCK_TEXT, SWEEP_MS } from '../src/router/shared.ts'
import { INBOUND_RATE_LIMIT, INBOUND_RATE_WINDOW_MS, SPAWN_FLUSH_DELAY_MS } from '../src/router/state.ts'
import { DISCORD_GUILD, DISCORD_OWNER, FakeConn, FakeStore, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${process.env.HOME ?? '/home'}/proj-keep`
const NAME = 'proj-keep'
const MIN = 60_000

type HarnessOpts = NonNullable<Parameters<typeof harness>[0]>
// A change the message store refused, or a message that ended without an outcome, fails the test process: a test must not
// pass over a row that was silently left as it was.
function storeLog(line: string): void {
  if (!/not kept|ended without an outcome/.test(line)) return
  process.stderr.write(`message store: ${line}\n`)
  process.exitCode = 1
}

type H = Awaited<ReturnType<typeof run>>

const PROJ_B = `${process.env.HOME ?? '/home'}/proj-b`
const withButtons = (h: H, words: string) => [...h.chat.sent].reverse().find(m => m.text.includes(words) && (m.opts?.rows ?? []).length > 0)

function newStore(): MessagesStore {
  return openMessages(':memory:', { next })
}

// An addons port whose gate holds every message while `hold` is set, in the name of `addon`.
class GateAddons implements AddonsPort {
  hold = false
  addon = 'cost-guard'
  gateCalls = 0
  infos: AddonInfo[] = [{ name: 'cost-guard', version: '1.0.0', enabled: true, running: true, status: 'running', provides: ['gate'] }]
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  list(): AddonInfo[] { return this.infos }
  async setEnabled(): Promise<string | null> { return null }
  async general(): Promise<string | null> { return null }
  async media(): Promise<null> { return null }
  async cleanText(text: string): Promise<{ text: string; unpolished: boolean }> { return { text, unpolished: false } }
  isAddon(name: string): boolean { return this.infos.some(i => i.name === name) }
  async gate(): Promise<{ addon: string } | null> {
    this.gateCalls++
    return this.hold ? { addon: this.addon } : null
  }
}

// A gate whose call number `slowAt` takes a while: that hand-over waits in it until `open` is called.
class SlowGate extends GateAddons {
  slowAt = 0
  calls = 0
  private waiting: Array<() => void> = []
  open(): void {
    this.slowAt = 0
    for (const go of this.waiting.splice(0)) go()
  }
  async gate(): Promise<{ addon: string } | null> {
    if (++this.calls === this.slowAt) await new Promise<void>(r => this.waiting.push(r))
    return null
  }
}

// `at`: the time the router starts at (a start that comes some time after the last run).
async function run(s: MessagesStore, opts: { mode?: IntakeMode; harness?: Partial<HarnessOpts>; transcript?: () => Promise<string>; at?: number } = {}) {
  let now = (): number => 0
  let locked = (): boolean => false
  const intake = makeIntake(s, { now: () => now(), log: storeLog, notice: () => {}, alert: () => {}, fatal: () => {}, locked: () => locked() }, opts.mode ?? 'keep')
  const ml = { transcribe: opts.transcript ?? (async () => ''), close: () => {} }
  const h = harness({ intake, ml, ...opts.harness })
  if (opts.at) (h.clock as unknown as { t: number }).t = opts.at
  now = () => h.clock.now()
  // As app.ts does: the lock of the router, and the stored one before the router has started.
  locked = () => h.router.locked || (opts.harness?.store?.isLocked() ?? false)
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  // Each update has its own key, as in the real chat: two edits of one message are two updates.
  h.chat.uniqueKeys = true
  const serial = new KeyedSerial()
  const onInbound = h.chat.onInbound.bind(h.chat)
  h.chat.onInbound = fn => onInbound(m => serial.run(`${m.chat.id}|${m.chat.thread ?? ''}`, () => fn(m)))
  const away = new Set<string>()
  const connected = h.agent.isConnected.bind(h.agent)
  const sendTo = h.agent.sendToSession.bind(h.agent)
  h.agent.isConnected = key => !away.has(String(key)) && connected(key)
  h.agent.sendToSession = (key, content, meta) => !away.has(String(key)) && sendTo(key, content, meta)
  const root = mkdtempSync(join(tmpdir(), 'keepw-'))
  h.store.inboxPath = (name: string) => join(root, name)
  ;(h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }).download = async (_ref, dest) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, 'bytes')
  }
  await h.router.start()
  await flush()
  return { ...h, intake, away }
}

async function connect(h: H, pid = 4242, extra: Record<string, unknown> = {}): Promise<Session> {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: pid, cwd: PROJ, ...extra })
  await flush()
  const s = h.router.registry.list().find(x => x.pid === pid)
  assert.ok(s, `the session of pid ${pid} is registered`)
  return s
}

async function back(h: H, s: Session): Promise<void> {
  h.away.delete(String(s.key))
  await connect(h, s.pid ?? 0)
  await pass(h, SPAWN_FLUSH_DELAY_MS)
}

async function pass(h: H, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}

const row = (s: MessagesStore, n: number): InboxRow | null => s.byMessage('' as ChatId, tgMsg(n))
const got = (h: H): string[] => h.agent.sent.map(x => x.content)
const said = (h: H, t: string): number => h.chat.texts().filter(x => x.includes(t)).length
const text = (h: H, t: string, n: number, over: Record<string, unknown> = {}) => h.chat.inbound(textFrom(t, { messageId: tgMsg(n), ...over }))
const edit = (h: H, t: string, n: number) => h.chat.inbound(textFrom(t, { kind: 'edited', messageId: tgMsg(n) }))

function buttons(h: H, words: string): Array<[string, string]> {
  const m = [...h.chat.sent].reverse().find(x => x.text.includes(words))
  return (m?.opts?.rows ?? []).flat().map(b => [b.text, b.data ?? ''])
}
let presses = 0
const tap = (h: H, data: string) => h.chat.callback({ pressId: `w${++presses}`, data, message: 0, from: h.router.ownerId })

function bridgeFor(h: H): AddonBridge {
  const db = { getAddonSetting: () => null, setAddonSetting: () => {}, addUsage: () => {}, listUsage: () => [], pruneUsage: () => {} }
  const bridge = new AddonBridge({
    db: db as unknown as ConstructorParameters<typeof AddonBridge>[0]['db'], weeklyLimitPct: 99, quota: async () => null, now: () => 0,
  })
  bridge.attach(h.router)
  return bridge
}

// ---------- the lock ----------

const LOCKED_ASK = 'came in while the bot was locked'
const lateButtons = (h: H): number => h.chat.sent.filter(m => (m.opts?.rows ?? []).some(r => r.some(b => (b.data ?? '').startsWith('lt:')))).length

// /lock means: ignore all messages until it is unlocked at the desk. Whoever wrote meanwhile may not be the owner, so
// nothing that came in during the lock is ever sent on by itself.
for (const minutes of [5, 11]) {
  test(`messages sent while locked wait with no buttons; after an unlock ${minutes} minutes later each is asked once, oldest first, and nothing goes by itself`, async () => {
    const s = newStore()
    const h = await run(s)
    await connect(h)
    setLocked(h.router, true, 'test')
    await text(h, 'one', 10)
    await text(h, 'two', 11)
    assert.equal(row(s, 10)?.state, 'waiting')
    assert.equal(row(s, 10)?.reason, 'locked')
    assert.equal(row(s, 11)?.reason, 'locked')
    assert.equal(said(h, LOCK_TEXT), 1)
    await pass(h, minutes * MIN)
    assert.deepEqual(got(h), [], 'a lock is never passed')
    assert.equal(lateButtons(h), 0, 'no buttons while locked')
    setLocked(h.router, false, 'test')
    await pass(h, 3 * SWEEP_MS)
    assert.deepEqual(got(h), [], 'nothing is sent on by itself after the unlock')
    const asked = h.chat.sent.filter(m => m.text.includes(LOCKED_ASK))
    assert.equal(asked.length, 2, JSON.stringify(h.chat.texts()))
    assert.deepEqual(asked.map(m => m.opts?.replyTo), [tgMsg(10), tgMsg(11)], 'oldest first')
    assert.deepEqual((asked[0]?.opts?.rows ?? []).flat().map(b => b.text), ['Send now', 'Drop'])
    assert.equal(row(s, 10)?.reason, 'locked')
    await tap(h, (asked[0]?.opts?.rows ?? [])[0]?.[0]?.data ?? '')
    await pass(h, 1000)
    assert.deepEqual(got(h), ['one'], 'Send now sends that one')
    await tap(h, (asked[1]?.opts?.rows ?? [])[0]?.[1]?.data ?? '')
    assert.equal(row(s, 11)?.state, 'dropped')
    await pass(h, 3 * SWEEP_MS)
    assert.deepEqual(got(h), ['one'])
    assert.equal(h.chat.sent.filter(m => m.text.includes(LOCKED_ASK)).length, 2, 'asked once each')
  })
}

test('a message sent on after the unlock and caught by a new lock waits again, and is asked again after the next unlock', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'one', 10)
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  const sendNow = buttons(h, LOCKED_ASK)[0]?.[1] ?? ''
  // The router is locked again before the queue reaches the message.
  const requeue = h.chat.requeue.bind(h.chat)
  h.chat.requeue = m => { setLocked(h.router, true, 'test'); requeue(m) }
  await tap(h, sendNow)
  h.chat.requeue = requeue
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(row(s, 10)?.reason, 'locked')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'not by itself, though it was sent on once')
  assert.equal(h.chat.sent.filter(m => m.text.includes(LOCKED_ASK)).length, 2)
})

test('an edit received while locked changes nothing and reaches no session without a tap', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  await text(h, `to ${NAME}: delivered text`, 9)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: first text`, 10)
  setLocked(h.router, true, 'test')
  await edit(h, `to ${NAME}: evil text`, 10)
  await edit(h, `to ${NAME}: evil correction`, 9)
  assert.equal(row(s, 10)?.prepared?.body, 'first text', 'the waiting original is as it was')
  setLocked(h.router, false, 'test')
  h.away.delete(String(ses.key))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['delivered text', 'first text'], 'the original goes by its own rule, unchanged, and no correction is sent')
  assert.equal(h.chat.sent.filter(m => m.text.includes(LOCKED_ASK)).length, 2, 'each edit is asked about')
})

// What the owner approves must be what is sent: the question shows the stored content, not only the chat message above it.
test('sent "A" and edited to "B" during the lock: one question that shows B, and the tap sends B once and ends both rows', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'A', 10)
  await edit(h, 'A2', 10)
  await edit(h, 'B', 10)
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  const asked = h.chat.sent.filter(m => m.text.includes(LOCKED_ASK))
  assert.equal(asked.length, 1, JSON.stringify(h.chat.texts()))
  assert.match(asked[0]?.text ?? '', /edited during the lock/)
  assert.match(asked[0]?.text ?? '', /\nB\n/)
  assert.doesNotMatch(asked[0]?.text ?? '', /A2/)
  assert.deepEqual(got(h), [])
  await tap(h, (asked[0]?.opts?.rows ?? [])[0]?.[0]?.data ?? '')
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['B'])
  assert.equal(s.open().length, 0, 'both rows have ended')
})

test('Drop on the question of a message edited during the lock drops the message and its edits', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'A', 10)
  await edit(h, 'B', 10)
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  await tap(h, buttons(h, LOCKED_ASK)[1]?.[1] ?? '')
  await pass(h, 2 * SWEEP_MS)
  assert.equal(s.open().length, 0)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.sent.filter(m => m.text.includes(LOCKED_ASK)).length, 1)
})

test('the locked question shows the stored text as plain text, cut at 300 characters with a mark, and names a voice note or file without text', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  const long = `*bold* [x](http://e.x) ${'y'.repeat(400)}`
  await text(h, long, 10)
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(11) }), kind: 'voice', fileRef: 'v11' })
  await h.chat.inbound({ ...textFrom('see this', { messageId: tgMsg(12) }), kind: 'document', fileRef: 'f12', fileName: 'report.pdf' })
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  const asked = h.chat.sent.filter(m => m.text.includes(LOCKED_ASK))
  assert.equal(asked.length, 3)
  const first = asked[0]?.text ?? ''
  assert.ok(first.includes(Array.from(long).slice(0, 300).join('')), first)
  assert.ok(!first.includes(Array.from(long).slice(0, 301).join('')))
  assert.match(first, new RegExp(`… \\(${Array.from(long).length - 300} more characters\\)`))
  assert.equal(asked[0]?.opts?.format, undefined, 'no markup is parsed')
  assert.match(asked[1]?.text ?? '', /voice note/i)
  assert.match(asked[1]?.text ?? '', /no text/i)
  assert.match(asked[2]?.text ?? '', /report\.pdf/)
  assert.match(asked[2]?.text ?? '', /see this/)
})

// The tap is checked against what its question was built from: a message that changed since is not sent by an old button.
const CHANGED = 'The message changed. Look at it again.'
const lockedAsks = (h: H) => h.chat.sent.filter(m => m.text.includes(LOCKED_ASK))
const sendNowOf = (m: { opts?: { rows?: Array<Array<{ data?: string }>> } } | undefined): string => m?.opts?.rows?.[0]?.[0]?.data ?? ''

test('an edit after the locked question is shown: a tap on the old question sends nothing and asks again; the second tap sends the shown text once', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'A', 10)
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  await edit(h, 'B', 10)
  const before = h.chat.answers.length
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.answers[before]?.text, CHANGED)
  assert.deepEqual(got(h), [], 'nothing is sent by the old button')
  assert.equal(lockedAsks(h).length, 2, 'asked again')
  assert.match(lockedAsks(h)[1]?.text ?? '', /\nB\n/)
  await tap(h, sendNowOf(lockedAsks(h)[1]))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['B'])
})

// The edit comes while the question is on its way to the chat: it shows the old text, and its button is not live yet.
async function editWhileAsking(s: MessagesStore): Promise<H> {
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'A', 10)
  const sendText = h.chat.sendText.bind(h.chat)
  let open: () => void = () => {}
  const held = new Promise<void>(r => { open = r })
  h.chat.sendText = async (t, o) => { if (t.includes(LOCKED_ASK)) await held; return sendText(t, o) }
  setLocked(h.router, false, 'test')
  await flush()
  await edit(h, 'B', 10)
  open()
  await pass(h, 1000)
  h.chat.sendText = sendText
  assert.equal(lockedAsks(h).length, 1)
  assert.match(lockedAsks(h)[0]?.text ?? '', /\nA\n/, 'the question shows the old text')
  return h
}

test('an edit while the locked question is being sent, then a tap: not sent, asked again, and the second tap sends the shown text once', async () => {
  const s = newStore()
  const h = await editWhileAsking(s)
  const before = h.chat.answers.length
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.answers[before]?.text, CHANGED)
  assert.deepEqual(got(h), [])
  assert.equal(lockedAsks(h).length, 2)
  assert.match(lockedAsks(h)[1]?.text ?? '', /\nB\n/)
  await tap(h, sendNowOf(lockedAsks(h)[1]))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['B'])
})

test('an edit while the locked question is being sent, a restart, then a tap on the old question: not sent, asked again, the second tap sends the shown text once', async () => {
  const s = newStore()
  const first = await editWhileAsking(s)
  const old = sendNowOf(lockedAsks(first)[0])
  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.equal(lockedAsks(h).length, 0, 'the old question is still the live one')
  const before = h.chat.answers.length
  await tap(h, old)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.answers[before]?.text, CHANGED)
  assert.deepEqual(got(h), [])
  assert.equal(lockedAsks(h).length, 1)
  assert.match(lockedAsks(h)[0]?.text ?? '', /\nB\n/)
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['B'])
})

// A message that came in during a lock never answers a permission request, whatever its text is by now.
async function withRequest(s: MessagesStore): Promise<H> {
  const h = await run(s)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  h.platform.away = true
  h.agent.receive(conn, { t: 'permission_request', request_id: 'abcde', tool_name: 'Bash', description: 'run', input_preview: '{"command":"ls"}' })
  await flush()
  assert.ok(h.router.pending.get('abcde'), 'the request waits')
  return h
}
// Taps Send now on every locked question there is, until none is new.
async function sendAllOn(h: H): Promise<void> {
  const done = new Set<string>()
  for (let i = 0; i < 6; i++) {
    const next = lockedAsks(h).map(sendNowOf).find(d => d !== '' && !done.has(d))
    if (next === undefined) return
    done.add(next)
    await tap(h, next)
    await pass(h, 2 * SWEEP_MS)
  }
}

test('a verdict typed while locked answers no permission request, also after the unlock', async () => {
  const s = newStore()
  const h = await withRequest(s)
  setLocked(h.router, true, 'test')
  await text(h, 'yes abcde', 10)
  assert.notEqual(row(s, 10)?.state, 'waiting', 'it is not kept')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  await sendAllOn(h)
  assert.ok(h.router.pending.get('abcde'), 'the request is not answered')
})

test('an edit to a verdict during the lock answers no permission request: the edit is not kept, and the message sent on is not a verdict', async () => {
  const s = newStore()
  const h = await withRequest(s)
  setLocked(h.router, true, 'test')
  await text(h, 'hello', 10)
  await edit(h, 'yes abcde', 10)
  assert.equal(s.open().filter(r => r.kind === 'edit').length, 0, 'the edit is not kept')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  await sendAllOn(h)
  assert.ok(h.router.pending.get('abcde'), 'the request is not answered')
})

test('an edit to a verdict after the locked question is shown answers no permission request, also over a restart', async () => {
  const s = newStore()
  const first = await withRequest(s)
  setLocked(first.router, true, 'test')
  await text(first, 'hello', 10)
  setLocked(first.router, false, 'test')
  await pass(first, 1000)
  await edit(first, 'yes abcde', 10)
  await sendAllOn(first)
  assert.ok(first.router.pending.get('abcde'), 'the request is not answered')
  assert.equal(said(first, 'is not used as an answer'), 1, JSON.stringify(first.chat.texts()))

  // The same message in a new start, with its request open again.
  const s2 = newStore()
  const a = await run(s2)
  setLocked(a.router, true, 'test')
  await text(a, 'hello', 10)
  setLocked(a.router, false, 'test')
  await pass(a, 1000)
  await edit(a, 'yes abcde', 10)
  const h = await withRequest(s2)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  for (const m of lockedAsks(a)) { await tap(h, sendNowOf(m)); await pass(h, 2 * SWEEP_MS) }
  await sendAllOn(h)
  assert.ok(h.router.pending.get('abcde'), 'the request is not answered')
})

test('a message of the lock that the router died on before it handled it, and a next start still locked: it carries the mark too, and an edit to a verdict answers nothing', async () => {
  const s = newStore()
  const first = await run(s)
  setLocked(first.router, true, 'test')
  // The row is written, and the router dies before it handles the message.
  ;(first.chat as unknown as { inboundFn: () => Promise<void> }).inboundFn = async () => {}
  await text(first, 'hello', 10)
  assert.equal(row(s, 10)?.state, 'received')

  const store = new FakeStore()
  store.setLocked(true)
  const h = await run(s, { harness: { store } })
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.equal(row(s, 10)?.reason, 'locked')
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  h.platform.away = true
  h.agent.receive(conn, { t: 'permission_request', request_id: 'abcde', tool_name: 'Bash', description: 'run', input_preview: '{"command":"ls"}' })
  await flush()
  assert.ok(h.router.pending.get('abcde'), 'the request waits')
  await edit(h, 'yes abcde', 10)
  await sendAllOn(h)
  assert.ok(h.router.pending.get('abcde'), 'the request is not answered')
  assert.equal(row(s, 10)?.state, 'refused')
})

// The edit comes after the tap was taken and before the message is handled: what was approved is what is sent.
test('an edit between the tap on the locked question and the hand-over: the approved text is sent once, and the edit is neither sent unseen nor lost', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'A', 10)
  setLocked(h.router, false, 'test')
  await pass(h, 1000)
  const requeue = h.chat.requeue.bind(h.chat)
  let held: Parameters<typeof requeue>[0] | null = null
  h.chat.requeue = m => { held = m }
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  h.chat.requeue = requeue
  assert.ok(held, 'the message is on its way')
  await edit(h, 'B', 10)
  requeue(held)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h).filter(x => x === 'A'), ['A'], JSON.stringify(got(h)))
  // B is either sent as a correction the owner made after the tap, or asked about: never dropped without a word.
  const corrected = got(h).length === 2 && /B/.test(got(h)[1] ?? '')
  const askedAbout = said(h, 'the edit was not put into it') === 1
  assert.ok(corrected || askedAbout, JSON.stringify([got(h), h.chat.texts()]))
  assert.ok(!got(h).includes('B') || corrected)
})

// The mark is written with the row, so a message of a lock is known as one however late it is handled.
type Fn = { inboundFn: (m: unknown) => Promise<void> }

test('a message of the lock that the router died on before it handled it, started again unlocked: asked, not delivered; Send now delivers it once', async () => {
  const s = newStore()
  const first = await run(s)
  setLocked(first.router, true, 'test')
  ;(first.chat as unknown as Fn).inboundFn = async () => {}
  await text(first, 'hello', 10)
  assert.equal(row(s, 10)?.state, 'received')

  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'not delivered by itself')
  assert.equal(row(s, 10)?.reason, 'locked')
  assert.equal(lockedAsks(h).length, 1, JSON.stringify(h.chat.texts()))
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(lockedAsks(h).length, 1)
})

test('a message of the lock that is still in the queue at the unlock: asked, not delivered; Send now delivers it once', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  const chat = h.chat as unknown as Fn
  const inboundFn = chat.inboundFn
  let open: () => void = () => {}
  const held = new Promise<void>(r => { open = r })
  chat.inboundFn = async m => { await held; return inboundFn(m) }
  const sent = text(h, 'hello', 10)
  await flush()
  chat.inboundFn = inboundFn
  setLocked(h.router, false, 'test')
  await flush()
  open()
  await sent
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'not delivered by itself')
  assert.equal(row(s, 10)?.reason, 'locked')
  assert.equal(lockedAsks(h).length, 1, JSON.stringify(h.chat.texts()))
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
})

test('a verdict of the lock that is handled only after the unlock answers nothing and is not kept', async () => {
  const s = newStore()
  const h = await withRequest(s)
  setLocked(h.router, true, 'test')
  const chat = h.chat as unknown as Fn
  const inboundFn = chat.inboundFn
  let open: () => void = () => {}
  const held = new Promise<void>(r => { open = r })
  chat.inboundFn = async m => { await held; return inboundFn(m) }
  const sent = text(h, 'yes abcde', 10)
  await flush()
  chat.inboundFn = inboundFn
  setLocked(h.router, false, 'test')
  open()
  await sent
  await pass(h, 2 * SWEEP_MS)
  assert.ok(h.router.pending.get('abcde'), 'the request is not answered')
  assert.equal(row(s, 10)?.state, 'refused')
  assert.equal(lockedAsks(h).length, 0)
})

// An album has one row per file. The joined message is one of a lock when any of its rows is.
const ALBUM = [
  { messageId: tgMsg(10), kind: 'photo' as const, fileRef: 'a10' },
  { messageId: tgMsg(11), kind: 'photo' as const, fileRef: 'a11' },
]
const album = (h: H) => h.chat.inbound({ ...textFrom('two photos', { messageId: tgMsg(10) }), kind: 'photo', fileRef: 'a10', album: ALBUM })
type Taker = { intakeFn: (item: unknown) => string }
// The lock is set only when the second file of the album comes in.
function lockAtSecondFile(h: H): void {
  const chat = h.chat as unknown as Taker
  const take = chat.intakeFn
  let n = 0
  chat.intakeFn = item => {
    if (++n === 2) h.router.locked = true
    return take(item)
  }
}
async function askedOnceSentOnce(h: H): Promise<void> {
  assert.equal(h.agent.sent.length, 0, 'not delivered by itself')
  assert.equal(lockedAsks(h).length, 1, JSON.stringify(h.chat.texts()))
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 3 * SWEEP_MS)
  assert.equal(h.agent.sent.length, 1, JSON.stringify(h.chat.texts()))
  assert.match(got(h)[0] ?? '', /two photos/)
  assert.equal(lockedAsks(h).length, 1, 'asked once')
}

test('an album received during a lock and handled after the unlock: asked once, delivered once after Send now', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  const chat = h.chat as unknown as Fn
  const inboundFn = chat.inboundFn
  let open: () => void = () => {}
  const held = new Promise<void>(r => { open = r })
  chat.inboundFn = async m => { await held; return inboundFn(m) }
  const sent = album(h)
  await flush()
  chat.inboundFn = inboundFn
  setLocked(h.router, false, 'test')
  await flush()
  open()
  await sent
  await pass(h, 2 * SWEEP_MS)
  await askedOnceSentOnce(h)
})

test('an album whose later file only came during the lock, handled after the unlock: asked once, delivered once after Send now', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  lockAtSecondFile(h)
  const chat = h.chat as unknown as Fn
  const inboundFn = chat.inboundFn
  chat.inboundFn = async m => { h.router.locked = false; return inboundFn(m) }
  await album(h)
  chat.inboundFn = inboundFn
  await pass(h, 2 * SWEEP_MS)
  await askedOnceSentOnce(h)
})

test('an album whose later file only came during the lock, a kill before it was handled, started again unlocked: asked once, delivered once after Send now', async () => {
  const s = newStore()
  const first = await run(s)
  lockAtSecondFile(first)
  ;(first.chat as unknown as Fn).inboundFn = async () => {}
  await album(first)

  const h = await run(s)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  await askedOnceSentOnce(h)
})

test('a permission verdict typed while locked is refused as today and never replayed', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'yes abcde', 10)
  assert.notEqual(row(s, 10)?.state, 'waiting')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  assert.equal(lateButtons(h), 0)
  assert.deepEqual(got(h), [])
})

test('a message of somebody else is never kept, locked or not', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'let me in', 10, { fromId: 'tg:999999' })
  assert.notEqual(row(s, 10)?.state, 'waiting')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
})

test('messages kept by the lock survive a restart: no buttons while the next start is still locked, and after the unlock they are asked, not sent', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  setLocked(first.router, true, 'test')
  await text(first, 'one', 10)
  const store = new FakeStore()
  store.setLocked(true)
  // The next start comes when the message is older than 10 minutes.
  const h = await run(s, { harness: { store }, at: first.clock.now() + 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 12 * MIN)
  assert.equal(lateButtons(h), 0, `no buttons while locked: ${JSON.stringify(h.chat.texts())}`)
  assert.deepEqual(got(h), [])
  setLocked(h.router, false, 'test')
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'nothing by itself')
  assert.equal(lateButtons(h), 1, 'asked once')
  assert.equal(lockedAsks(h).length, 1, `the question of the lock, not the general one: ${JSON.stringify(h.chat.texts())}`)
  assert.match(lockedAsks(h)[0]?.text ?? '', /\none\n/, 'it shows the stored content')
  assert.equal(row(s, 10)?.reason, 'locked')
  const sendNow = [...h.chat.sent].reverse().find(m => (m.opts?.rows ?? []).length > 0)?.opts?.rows?.[0]?.[0]?.data ?? ''
  await tap(h, sendNow)
  await pass(h, 1000)
  assert.deepEqual(got(h), ['one'])
})

test('messages kept by the lock and a start that is not locked: they are asked at the sweep, not sent', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  setLocked(first.router, true, 'test')
  await text(first, 'one', 10)
  const h = await run(s, { at: first.clock.now() + 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(h.chat.sent.filter(m => m.text.includes(LOCKED_ASK)).length, 1, JSON.stringify(h.chat.texts()))
  assert.match(lockedAsks(h)[0]?.text ?? '', /\none\n/, 'it shows the stored content')
  assert.equal(lateButtons(h), 1, 'one question, and not the general one of a restart')
  assert.equal(row(s, 10)?.reason, 'locked')
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(got(h), ['one'])
})

// ---------- the rate limit ----------

test('twenty messages over the rate limit are kept with one notice and arrive in order when the limit frees', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  const total = INBOUND_RATE_LIMIT + 20
  for (let i = 0; i < total; i++) await text(h, `m${i}`, 100 + i)
  assert.equal(got(h).length, INBOUND_RATE_LIMIT)
  assert.equal(row(s, 100 + INBOUND_RATE_LIMIT)?.reason, 'rate-limit')
  assert.equal(said(h, 'I keep the rest and go on in a moment'), 1, JSON.stringify(h.chat.texts().slice(-3)))
  assert.equal(said(h, 'Dropping extras'), 0)
  await pass(h, INBOUND_RATE_WINDOW_MS + SWEEP_MS)
  assert.deepEqual(got(h), Array.from({ length: total }, (_, i) => `m${i}`))
  assert.equal(said(h, 'dropped by the rate limit'), 0)
  assert.equal(said(h, 'I keep the rest and go on in a moment'), 1)
})

test('a message that comes while others wait for the rate limit waits behind them', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  for (let i = 0; i <= INBOUND_RATE_LIMIT; i++) await text(h, `m${i}`, 100 + i)
  // The window has moved on for the limiter, and the kept one has not gone on yet.
  h.clock.advance(INBOUND_RATE_WINDOW_MS - 1)
  h.clock.advance(1)
  const before = got(h).length
  await text(h, 'late', 500)
  await pass(h, SWEEP_MS)
  const tail = got(h).slice(before - 0)
  assert.deepEqual(got(h).slice(-2), [`m${INBOUND_RATE_LIMIT}`, 'late'], JSON.stringify(tail))
})

// ---------- the quota ----------

const topicChat = (topic: ThreadId) => ({ kind: 'home' as const, id: DISCORD_GUILD as ChatId, thread: topic })
const dcMsg = (channel: string, n: number): MessageId => `dc:${channel}:${1_000_000_000_000_000_500n + BigInt(n)}` as MessageId

// A group-mode router with the topic of PROJ and no live session, and a quota the test sets.
async function quotaSetup(s: MessagesStore) {
  const quota = { refusal: 'weekly quota at 99%' as string | null, asked: 0 }
  const h = await run(s, { harness: { discord: true, groupId: DISCORD_GUILD as ChatId, ownerUserId: DISCORD_OWNER, quotaRefusal: async () => { quota.asked++; return quota.refusal } } })
  await connect(h)
  const topic = h.chat.topicOps.find(o => o.op === 'create')?.threadId
  assert.ok(topic, 'the topic of the folder exists')
  for (const x of h.router.registry.list()) h.router.registry.remove(x.key)
  const channel = topic.slice('dc:'.length)
  const send = (t: string, n: number) => h.chat.inbound(textFrom(t, { messageId: dcMsg(channel, n), fromId: DISCORD_OWNER, chat: topicChat(topic) }))
  const rowOf = (n: number) => s.byMessage(DISCORD_GUILD as ChatId, dcMsg(channel, n))
  const tapIn = (data: string) => h.chat.callback({ pressId: `q${++presses}`, data, message: 0, from: h.router.ownerId, chat: topicChat(topic) })
  return { h, quota, send, rowOf, tapIn }
}

test('a message not started for the quota waits with Start anyway / Drop, and is started by itself when the quota is back', async () => {
  const s = newStore()
  const { h, quota, send, rowOf } = await quotaSetup(s)
  await send('do it', 4)
  assert.equal(rowOf(4)?.state, 'waiting', JSON.stringify(h.chat.texts()))
  assert.equal(rowOf(4)?.reason, 'quota')
  assert.equal(said(h, 'Not started by itself: weekly quota at 99%.'), 1)
  assert.deepEqual(buttons(h, 'Not started by itself').map(b => b[0]), ['Start anyway', 'Drop'])
  assert.equal(h.agent.startedSessions.length, 0)
  const asked = quota.asked
  await pass(h, 2 * MIN)
  assert.equal(quota.asked, asked, 'the quota is not asked again within 5 minutes')
  quota.refusal = null
  await pass(h, 4 * MIN)
  assert.equal(h.agent.startedSessions.length, 1, 'started within the 10 minutes')
  await connect(h, 5151, { spawnToken: h.agent.spawnTokens[0] })
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['do it'])
})

test('Start anyway starts the kept message at once, and a quota that stays away never starts it by itself', async () => {
  const s = newStore()
  const { h, send, rowOf, tapIn } = await quotaSetup(s)
  await send('do it', 4)
  await pass(h, 12 * MIN)
  assert.equal(h.agent.startedSessions.length, 0)
  assert.equal(rowOf(4)?.reason, 'quota')
  assert.equal(said(h, 'Not started by itself'), 1, 'asked once')
  await tapIn(buttons(h, 'Not started by itself')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1, JSON.stringify(h.chat.texts().slice(-3)))
})

// ---------- holds ----------

test('a held message survives a restart: its addon releases it once, and another addon is refused', async () => {
  const s = newStore()
  const addons = new GateAddons()
  addons.hold = true
  const first = await run(s, { harness: { addons } })
  await connect(first)
  await text(first, `to ${NAME}: hello`, 10)
  assert.equal(row(s, 10)?.reason, 'held')

  const again = new GateAddons()
  again.hold = true
  const h = await run(s, { harness: { addons: again } })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS)
  assert.equal(h.chat.sent.filter(m => (m.opts?.rows ?? []).length > 0).length, 0, 'the router asks nothing: the hold is the addon\'s')
  const bridge = bridgeFor(h)
  const other = (await bridge.request('route', 'release', { messageId: 'tg:10' })) as { ok: boolean; error?: string }
  assert.equal(other.ok, false)
  assert.match(other.error ?? '', /no message of yours/)
  assert.deepEqual(await bridge.request('cost-guard', 'release', { messageId: 'tg:10' }), { ok: true })
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
  assert.equal(again.gateCalls, 0, 'a release is not gated again')
  const twice = (await bridge.request('cost-guard', 'release', { messageId: 'tg:10' })) as { ok: boolean }
  assert.equal(twice.ok, false)
  assert.deepEqual(got(h), ['hello'])
})

test('after a restart the key of a held message belongs to a session with other rights: release is refused, the hold stays, and drop does not touch that session', async () => {
  const s = newStore()
  const addons = new GateAddons()
  addons.hold = true
  const first = await run(s, { harness: { addons } })
  const ses = await connect(first)
  ses.startedWith = { profile: 'claude', readOnly: true }
  await text(first, `to ${NAME}: hello`, 10)
  assert.equal(row(s, 10)?.reason, 'held')

  const h = await run(s, { harness: { addons: new GateAddons() } })
  // The same key, and write rights now: it is not the session the message was meant for.
  const other = await connect(h)
  other.startedWith = { profile: 'claude', readOnly: false }
  const bridge = bridgeFor(h)
  const res = (await bridge.request('cost-guard', 'release', { messageId: 'tg:10' })) as { ok: boolean; error?: string }
  assert.equal(res.ok, false)
  assert.match(res.error ?? '', /gone or not connected/)
  assert.deepEqual(got(h), [])
  assert.equal(h.router.holds.size, 1, 'the hold stays')
  assert.equal(row(s, 10)?.reason, 'held')
  const held = (await bridge.request('cost-guard', 'held', { messageId: 'tg:10' })) as { ok: boolean; session?: unknown }
  assert.equal(held.ok, true)
  assert.equal(held.session, null, 'the session of the hold is gone: the one that has its key is not named')
  assert.deepEqual(await bridge.request('cost-guard', 'drop', { messageId: 'tg:10' }), { ok: true })
  assert.equal(other.reacted.length, 0, 'the other session follows no reaction of this message')
})

test('a hold dropped by its addon after a restart ends the message', async () => {
  const s = newStore()
  const addons = new GateAddons()
  addons.hold = true
  const first = await run(s, { harness: { addons } })
  await connect(first)
  await text(first, `to ${NAME}: hello`, 10)
  const h = await run(s, { harness: { addons: new GateAddons() } })
  await connect(h)
  const bridge = bridgeFor(h)
  assert.deepEqual(await bridge.request('cost-guard', 'drop', { messageId: 'tg:10' }), { ok: true })
  assert.notEqual(row(s, 10)?.state, 'waiting')
  await pass(h, SESSIONS_BACK_MS + SWEEP_MS)
  assert.deepEqual(got(h), [])
})

// Review of WP7, point 1.
test('a released hold that has to wait for its session is not asked about again, also after a restart', async () => {
  const s = newStore()
  const addons = new GateAddons()
  addons.hold = true
  const first = await run(s, { harness: { addons } })
  const ses = await connect(first)
  await text(first, `to ${NAME}: hello`, 10)
  assert.equal(addons.gateCalls, 1)
  // The owner releases it, and the session does not take it at that moment.
  const sendTo = first.agent.sendToSession
  first.agent.sendToSession = () => false
  const res = (await bridgeFor(first).request('cost-guard', 'release', { messageId: 'tg:10' })) as { ok: boolean }
  assert.equal(res.ok, true, 'the release is taken: the message is kept for the session')
  assert.equal(row(s, 10)?.reason, 'not-connected')
  assert.equal(first.router.holds.size, 0, 'it is no hold any more')
  first.agent.sendToSession = sendTo
  void ses

  const again = new GateAddons()
  again.hold = true
  const h = await run(s, { harness: { addons: again } })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(again.gateCalls, 0, 'the owner is not asked twice about one message')
  assert.equal(row(s, 10)?.state, 'handed')
})

test('more holds than the cap: none of the kept rows is lost, the oldest can still be released', async () => {
  const s = newStore()
  const addons = new GateAddons()
  addons.hold = true
  const h = await run(s, { harness: { addons } })
  await connect(h)
  const total = HOLD_CAP + 2
  for (let i = 0; i < total; i++) {
    await text(h, `to ${NAME}: m${i}`, 1000 + i)
    h.clock.advance(INBOUND_RATE_WINDOW_MS)
  }
  assert.equal(row(s, 1000)?.reason, 'held')
  assert.deepEqual(await bridgeFor(h).request('cost-guard', 'release', { messageId: 'tg:1000' }), { ok: true })
  assert.deepEqual(got(h), ['m0'])
})

// ---------- edits ----------

test('an edit of a message that still waits replaces its text in place: the session gets the new text once', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: first text`, 10)
  await edit(h, `to ${NAME}: final text`, 10)
  assert.equal(row(s, 10)?.prepared?.body, 'final text')
  const edits = s.open().filter(r => r.kind === 'edit')
  assert.equal(edits.length, 0, 'the edit row is done')
  await back(h, ses)
  assert.deepEqual(got(h), ['final text'])
})

test('an edit during the transcription of a voice note changes only its caption: the transcript stays', async () => {
  const s = newStore()
  let done: (t: string) => void = () => {}
  const h = await run(s, { transcript: () => new Promise<string>(r => { done = r }) })
  const ses = await connect(h)
  h.away.add(String(ses.key))
  const sent = h.chat.inbound({ ...textFrom(`to ${NAME}: look at this`, { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  await flush()
  const edited = edit(h, `to ${NAME}: look at that`, 10)
  await flush()
  done('spoken words')
  await sent
  await edited
  await flush()
  assert.equal(row(s, 10)?.reason, 'not-connected', JSON.stringify(h.chat.texts()))
  assert.match(row(s, 10)?.prepared?.body ?? '', /look at that/)
  assert.match(row(s, 10)?.prepared?.body ?? '', /spoken words/)
  await back(h, ses)
  assert.equal(got(h).length, 1)
  assert.match(got(h)[0] ?? '', /look at that\nspoken words/)
})

test('an edit after a restart reaches the session that got the original, as a correction', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  await text(first, `to ${NAME}: first text`, 10)
  assert.deepEqual(got(first), ['first text'])

  const h = await run(s)
  await connect(h)
  await edit(h, `to ${NAME}: final text`, 10)
  assert.equal(got(h).length, 1, JSON.stringify(h.chat.texts()))
  assert.match(got(h)[0] ?? '', /^\[correction: the owner edited message #10; new text below, it replaces the old one\]\n/)
  assert.match(got(h)[0] ?? '', /final text/)
  assert.equal(h.agent.sent[0]?.meta.edit_of, '10')
  assert.equal(s.open().filter(r => r.kind === 'edit').length, 0)
  const editRow = s.byMessage('' as ChatId, tgMsg(10))
  assert.equal(editRow?.kind, 'message')
})

test('an edit whose session has ended asks once: Send as a new message / Drop; sent as new, it is routed as a new message', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  await text(first, `to ${NAME}: first text`, 10)

  const h = await run(s)
  // The session that got it is gone; another one runs in the folder.
  await connect(h, 6161)
  await edit(h, `to ${NAME}: final text`, 10)
  assert.equal(said(h, 'The session that got this message has ended.'), 1, JSON.stringify(h.chat.texts()))
  assert.deepEqual(buttons(h, 'has ended').map(b => b[0]), ['Send as a new message', 'Drop'])
  assert.deepEqual(got(h), [])
  const waiting = s.open().filter(r => r.kind === 'edit')
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0]?.editOf, row(s, 10)?.id, 'the edit row names its original')
  await tap(h, buttons(h, 'has ended')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.deepEqual(got(h), ['final text'])
  assert.equal(s.open().length, 0)
})

test('an edit of a message whose start failed is not put into it (its routing prefix is not known any more): the owner is asked', async () => {
  const s = newStore()
  const h = await run(s)
  const cap = h.router as unknown as { maxSpawnedSessions: number }
  const max = cap.maxSpawnedSessions
  cap.maxSpawnedSessions = 0
  await text(h, `new ${NAME} @claude: one`, 10)
  assert.equal(row(s, 10)?.reason, 'start-failed')
  await edit(h, `new ${NAME} @claude: uno`, 10)
  assert.equal(said(h, 'the edit was not put into it'), 1, JSON.stringify(h.chat.texts()))
  assert.deepEqual(buttons(h, 'the edit was not put into it').map(b => b[0]), ['Send as a new message', 'Drop'])
  cap.maxSpawnedSessions = max
  await tap(h, buttons(h, 'did not start:')[0]?.[1] ?? '')
  await pass(h, 1000)
  await connect(h, 777, { spawnToken: h.agent.spawnTokens[0] })
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['one'], 'the session never gets a routing prefix')
})

test('an edit of a message that waits for its start is not put into it either', async () => {
  const s = newStore()
  const h = await run(s)
  await text(h, `new ${NAME} @claude: one`, 10)
  assert.equal(row(s, 10)?.reason, 'starting')
  await edit(h, `new ${NAME} @claude: uno`, 10)
  assert.equal(said(h, 'the edit was not put into it'), 1)
  await connect(h, 777, { spawnToken: h.agent.spawnTokens[0] })
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['one'])
})

test('an edit of a handed message whose session cannot take it now asks, and never says Send it again', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  await text(h, `to ${NAME}: first text`, 10)
  h.away.add(String(ses.key))
  await edit(h, `to ${NAME}: final text`, 10)
  assert.equal(said(h, 'Send it again'), 0, JSON.stringify(h.chat.texts()))
  assert.equal(said(h, 'The session that got this message has ended.'), 1)
  assert.deepEqual(got(h), ['first text'])
})

test('a row that ended by its outcome is not counted as being handled any more', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  await text(h, '/pending', 10)
  await text(h, `to ${NAME}: hello`, 11)
  await pass(h, 1000)
  for (const r of s.byMessage('' as ChatId, tgMsg(10)) ? [10, 11] : []) {
    const id = row(s, r)?.id ?? -1
    assert.equal(h.intake.busy(id), false, `row of message ${r}`)
  }
  assert.equal(row(s, 10)?.state, 'done')
})

// ---------- findings of the review of 2831044 ----------

test('K2: asked about, then edited, then a restart more than 10 minutes later: a tap on the old question sends nothing and brings a new question with the new text', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  setLocked(first.router, true, 'test')
  await text(first, 'A', 10)
  setLocked(first.router, false, 'test')
  await pass(first, 1000)
  const old = sendNowOf(lockedAsks(first)[0])
  await edit(first, 'B', 10)

  const h = await run(s, { at: first.clock.now() + 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.equal(row(s, 10)?.reason, 'locked', 'not turned into a stale row')
  const before = h.chat.answers.length
  await tap(h, old)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.answers[before]?.text, CHANGED)
  assert.deepEqual(got(h), [])
  assert.equal(lockedAsks(h).length, 1, JSON.stringify(h.chat.texts()))
  assert.match(lockedAsks(h)[0]?.text ?? '', /\nB\n/)
  await tap(h, sendNowOf(lockedAsks(h)[0]))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['B'])
})

test('K2: a message of the lock that was never handled, and a restart more than 10 minutes later: the question of the lock, not delivered', async () => {
  const s = newStore()
  const first = await run(s)
  setLocked(first.router, true, 'test')
  ;(first.chat as unknown as Fn).inboundFn = async () => {}
  await text(first, 'hello', 10)
  const h = await run(s, { at: first.clock.now() + 11 * MIN })
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2 * SWEEP_MS)
  assert.deepEqual(got(h), [])
  assert.equal(lockedAsks(h).length, 1, JSON.stringify(h.chat.texts()))
  assert.match(lockedAsks(h)[0]?.text ?? '', /\nhello\n/)
  assert.equal(lateButtons(h), 1)
})

test('K3: two looks at the locked messages at once ask about each message once', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  setLocked(h.router, true, 'test')
  await text(h, 'one', 10)
  await text(h, 'two', 11)
  await text(h, 'three', 12)
  // The first question takes long to send: the second run asks about the other messages meanwhile, and the first run
  // comes to them after that.
  const sendText = h.chat.sendText.bind(h.chat)
  let questions = 0
  h.chat.sendText = async (t, o) => {
    if (t.includes(LOCKED_ASK) && ++questions === 1) for (let i = 0; i < 20; i++) await flush()
    return sendText(t, o)
  }
  h.router.locked = false
  const a = askLocked(h.router)
  await flush()
  const b = askLocked(h.router)
  await Promise.all([a, b])
  await pass(h, 2 * SWEEP_MS)
  h.chat.sendText = sendText
  assert.equal(lockedAsks(h).length, 3, JSON.stringify(h.chat.texts()))
  assert.equal(s.liveButtons('late').length, 3)
})

test('K1: a failed transcription whose question could not be sent is asked about again at the sweep, with the same words and Retry / Drop', async () => {
  const s = newStore()
  const h = await run(s, { transcript: async () => { throw new Error('worker down') } })
  await connect(h)
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = async (t, o) => {
    if (t.includes('Could not transcribe')) throw new Error('chat is down')
    return sendText(t, o)
  }
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  await flush()
  assert.equal(row(s, 10)?.reason, 'transcription-failed')
  assert.equal(lateButtons(h), 0, 'the question did not go out')
  h.chat.sendText = sendText
  await pass(h, 2 * SWEEP_MS)
  const asked = h.chat.sent.filter(m => m.text.includes('Could not transcribe: worker down.'))
  assert.equal(asked.length, 1, JSON.stringify(h.chat.texts()))
  assert.deepEqual((asked[0]?.opts?.rows ?? []).flat().map(b => b.text), ['Retry', 'Drop'])
  await pass(h, 3 * SWEEP_MS)
  assert.equal(h.chat.sent.filter(m => m.text.includes('Could not transcribe')).length, 1, 'asked once')
})

test('K1: a start that failed and an edit that could not be delivered, whose questions could not be sent, are asked about again with their own words', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = async (t, o) => {
    if ((o?.rows ?? []).length > 0) throw new Error('chat is down')
    return sendText(t, o)
  }
  const cap = h.router as unknown as { maxSpawnedSessions: number }
  const max = cap.maxSpawnedSessions
  cap.maxSpawnedSessions = 0
  await text(h, `new ${NAME} @claude: one`, 10)
  cap.maxSpawnedSessions = max
  assert.equal(row(s, 10)?.reason, 'start-failed')
  await text(h, `to ${NAME}: first text`, 11)
  h.away.add(String(ses.key))
  await edit(h, `to ${NAME}: final text`, 11)
  assert.equal(lateButtons(h), 0)
  h.chat.sendText = sendText
  await pass(h, 2 * SWEEP_MS)
  const start = withButtons(h, 'did not start')
  assert.ok(start, JSON.stringify(h.chat.texts()))
  assert.ok(!h.chat.texts().some(t => /restart/i.test(t)), 'no words about a restart: there was none')
  assert.deepEqual((start.opts?.rows ?? []).flat().map(b => b.text), ['Retry', 'Drop'])
  const ed = withButtons(h, 'The session that got this message has ended.')
  assert.ok(ed, JSON.stringify(h.chat.texts()))
  assert.deepEqual((ed.opts?.rows ?? []).flat().map(b => b.text), ['Send as a new message', 'Drop'])
})

test('K5: a pick of another session for a message that is being handed to its first one, or was, does nothing: one session gets it', async () => {
  const s = newStore()
  const gate = new SlowGate()
  const h = await run(s, { harness: { addons: gate } })
  h.platform.dirs.add(PROJ_B)
  h.agent.trusted.add(PROJ_B)
  const a = await connect(h, 4242)
  // The first session is away, and an older message waits for it.
  h.away.add(String(a.key))
  await text(h, `to ${NAME}: older`, 10)
  h.away.delete(String(a.key))
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4243, cwd: PROJ_B })
  await flush()
  await text(h, 'hello', 11)
  const ask = [...h.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:s:/.test(b.data ?? '')))
  assert.ok(ask, JSON.stringify(h.chat.texts()))
  const pickOf = (name: RegExp) => (ask.opts?.rows ?? []).flat().find(b => name.test(b.text))?.data ?? ''
  // The first pick: the message waits its turn behind the older one, for the first session.
  await tap(h, pickOf(/proj-keep/))
  assert.equal(row(s, 11)?.reason, 'not-connected', JSON.stringify(h.chat.answers.slice(-1)))
  // The session takes its messages: the older one goes, and the hand-over of this one is under way (its gate takes a
  // while) when the other session is picked.
  gate.slowAt = gate.calls + 2
  await connect(h, 4242)
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['older'], 'the hand-over of the second is still under way')
  const before = h.chat.answers.length
  await tap(h, pickOf(/proj-b/))
  assert.equal(h.chat.answers[before]?.text, 'Already handled.')
  gate.open()
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['older', 'hello'], 'one hand-over')
  assert.ok(h.agent.sent.every(x => x.key === a.key), 'and to the first session only')
  await tap(h, pickOf(/proj-b/))
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['older', 'hello'], 'a pick after the hand-over sends nothing either')
})

test('K6: a kept message without a prepared body is prepared at its hand-over and does not hold back the newer ones', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: old`, 10)
  await text(h, `to ${NAME}: new`, 11)
  const id = row(s, 10)?.id ?? -1
  s.patch(id, { prepared: null }, h.clock.now())
  await back(h, ses)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(got(h).length, 2, JSON.stringify([got(h), h.chat.texts()]))
  assert.match(got(h)[0] ?? '', /old/)
  assert.equal(got(h)[1], 'new')
  assert.equal(row(s, 10)?.state, 'handed')
})

test('a message that only waits its turn behind earlier ones is told so, not that its session is not connected', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: first`, 10)
  // The session can take messages again, and the kept one has not gone yet.
  h.away.delete(String(ses.key))
  await text(h, `to ${NAME}: second`, 11)
  assert.equal(said(h, `Earlier messages for ${NAME} go first`), 1, JSON.stringify(h.chat.texts()))
  assert.equal(h.chat.texts().filter(t => /not connected/.test(t)).length, 1, 'only the first one was told that')
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['first', 'second'])
})

// A failure row whose question never went out ends two days after its receipt, by the state rule: only these reasons.
test('the state rule: a never-asked failure row expires 2 x 24 h after its receipt, not a millisecond before, and no other never-asked row does', () => {
  const T0 = 1_000_000
  const base = { state: 'waiting' as const, step: null, receivedAt: T0, lateOk: false, askedAt: null, kind: 'message' as const, prepared: null, target: null }
  for (const reason of ['start-failed', 'transcription-failed', 'download-failed'] as const) {
    assert.equal(next({ ...base, reason }, { t: 'expire' }, T0 + 2 * ASK_EXPIRE_MS - 1).ok, false, `${reason}, just before`)
    const after = next({ ...base, reason }, { t: 'expire' }, T0 + 2 * ASK_EXPIRE_MS)
    assert.equal(after.ok && after.state, 'expired', `${reason}, just after`)
  }
  for (const reason of ['stale', 'interrupted', 'needs-choice', 'held', 'not-connected', 'locked', 'rate-limit', 'quota', 'starting', 'backend-down'] as const) {
    assert.equal(next({ ...base, reason }, { t: 'expire' }, T0 + 10 * ASK_EXPIRE_MS).ok, false, `${reason} is not ended unasked`)
  }
})

test('a chat that refuses every send for two days: the failed voice message ends, its kept audio is gone from the disk, and the next sweep logs nothing', async () => {
  const s = newStore()
  const lines: string[] = []
  const h = await run(s, { transcript: async () => { throw new Error('worker down') } })
  const log = h.router.logger.log.bind(h.router.logger)
  h.router.logger.log = (l: string) => { lines.push(l); log(l) }
  await connect(h)
  h.chat.sendText = async () => { throw new Error('chat is down') }
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  await flush()
  assert.equal(row(s, 10)?.reason, 'transcription-failed')
  const audio = row(s, 10)?.files.find(f => f.kind === 'voice')?.path ?? ''
  assert.ok(audio !== '' && existsSync(audio), 'the audio is kept for a Retry')
  ;(h.clock as unknown as { t: number }).t += 2 * ASK_EXPIRE_MS - 10 * MIN
  await pass(h, 2 * SWEEP_MS)
  assert.equal(row(s, 10)?.state, 'waiting', 'not before the two days')
  ;(h.clock as unknown as { t: number }).t += 10 * MIN
  await pass(h, 2 * SWEEP_MS)
  assert.equal(row(s, 10)?.state, 'expired')
  assert.equal(existsSync(audio), false, 'the audio is gone')
  lines.length = 0
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(lines.filter(l => /not expired|expire/i.test(l)), [])
})

// ---------- /pending ----------

test('pendingText: one line per open message with its age, reason, the first 60 characters and the project, at most 20', () => {
  const base = { payload: { text: 'x'.repeat(100) }, receivedAt: 0, state: 'waiting', reason: 'not-connected', target: { name: 'vault' }, kind: 'message' } as unknown as InboxRow
  const one = pendingText([base], 5 * MIN)
  assert.match(one, /5 min/)
  assert.match(one, /not-connected/)
  assert.match(one, /vault/)
  assert.ok(one.includes('x'.repeat(60)) && !one.includes('x'.repeat(61)))
  const many = pendingText(Array.from({ length: 25 }, () => base), MIN)
  assert.equal(many.split('\n').filter(l => l.includes('not-connected')).length, 20)
  assert.match(many, /5 more/)
  assert.equal(pendingText([], 0), 'No open messages.')
})

test('/pending lists the open messages to the owner, and says so when the message store is off', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello there`, 10)
  await text(h, '/pending', 11)
  const line = h.chat.texts().find(t => t.includes('hello there') && t.includes('not-connected'))
  assert.ok(line, JSON.stringify(h.chat.texts()))
  assert.match(line, new RegExp(NAME))

  // With nothing waiting it says so: the command's own row is not listed.
  const calm = await run(newStore())
  await text(calm, '/pending', 20)
  assert.deepEqual(calm.chat.texts().slice(-1), ['No open messages.'])
  assert.ok(!h.chat.texts().some(t => t.includes('/pending')), 'the command does not list itself')

  const off = harness({})
  await off.router.start()
  await off.chat.inbound(textFrom('/pending', { messageId: tgMsg(12) }))
  if (process.env.STOLIK_TEST_INBOX !== 'shadow') assert.ok(off.chat.texts().some(t => t.includes('The message store is off')), JSON.stringify(off.chat.texts()))
})

for (const mode of ['shadow', 'on'] as const) {
  test(`with inbox "${mode}" the lock and the rate limit refuse as today`, async () => {
    const s = newStore()
    const h = await run(s, { mode })
    await connect(h)
    setLocked(h.router, true, 'test')
    await text(h, 'one', 10)
    assert.notEqual(row(s, 10)?.state, 'waiting')
    setLocked(h.router, false, 'test')
    await pass(h, 2 * SWEEP_MS)
    assert.deepEqual(got(h), [])
    for (let i = 0; i <= INBOUND_RATE_LIMIT; i++) await text(h, `m${i}`, 100 + i)
    assert.equal(said(h, 'Dropping extras'), 1)
    assert.equal(said(h, 'I keep the rest'), 0)
    await pass(h, AUTO_DELIVER_MS)
    assert.equal(got(h).length, INBOUND_RATE_LIMIT)
  })
}

// K6 of the final review: a kept row that cannot be prepared.
test('K6: a kept voice note that cannot be prepared at its hand-over ends once, with one notice, and does not hold back newer messages', async () => {
  const s = newStore()
  let calls = 0
  const h = await run(s, { transcript: async () => (calls++ === 0 ? 'spoken words' : '') })
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await h.chat.inbound({ ...textFrom(`to ${NAME}:`, { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  await text(h, `to ${NAME}: new`, 11)
  const id = row(s, 10)?.id ?? -1
  assert.equal(row(s, 10)?.reason, 'not-connected', JSON.stringify([row(s, 10)?.state, row(s, 10)?.reason, h.chat.texts()]))
  s.patch(id, { prepared: null, transcriptRaw: null }, h.clock.now())
  await back(h, ses)
  await pass(h, 6 * SWEEP_MS)
  assert.equal(said(h, 'no speech detected'), 1, JSON.stringify(h.chat.texts()))
  const kept = row(s, 10)
  assert.ok(kept && kept.state !== 'waiting' && kept.settledAt !== null, JSON.stringify([kept?.state, kept?.reason]))
  assert.deepEqual(got(h), ['new'], 'the newer message is not held back')
})
