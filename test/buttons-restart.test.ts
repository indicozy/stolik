// Config `buttons: "durable"` (step 12a): the entries behind route, resume, opencode, addon and voice echo buttons are rows
// of the message store, so a new router on the same file still answers a keyboard of the last one. Each kind: the tap
// works after a restart or says why not; a second tap says "Already handled"; an expired one says so; a tap the router was
// killed on is told to the owner with Do it again; and with `buttons` absent everything is as before.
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
import { next } from '../src/brain/inbox.ts'
import type { InboxRow, MessagesStore, SessionRef } from '../src/brain/messages-types.ts'
import type { Session } from '../src/brain/sessions.ts'
import type { AddonInfo, AddonsPort } from '../src/ports.ts'
import { AddonBridge } from '../src/router/addon-bridge.ts'
import type { DeskPort } from '../src/router/core.ts'
import { setLocked } from '../src/router/handlers/socket.ts'
import { stripStaleKeyboards } from '../src/router/handlers/timers.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { SWEEP_MS } from '../src/router/shared.ts'
import { ROUTE_PENDING_TTL_MS } from '../src/brain/route.ts'
import { sendVoiceEcho } from '../src/router/voice.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const HOME = process.env.HOME ?? '/home'
const PROJ = `${HOME}/proj-btn`
const PROJ2 = `${HOME}/proj-two`
const DAY = 24 * 60 * 60 * 1000
const HANDLED = 'Already handled.'

type HarnessOpts = NonNullable<Parameters<typeof harness>[0]>
function storeLog(line: string): void {
  if (!/not kept|ended without an outcome/.test(line)) return
  process.stderr.write(`message store: ${line}\n`)
  process.exitCode = 1
}
type H = Awaited<ReturnType<typeof run>>
const newStore = (): MessagesStore => openMessages(':memory:', { next })

async function run(s: MessagesStore, opts: { buttons?: 'memory' | 'durable'; mode?: IntakeMode; harness?: Partial<HarnessOpts>; transcript?: string } = {}) {
  let now = (): number => 0
  const intake = makeIntake(s, { now: () => now(), log: storeLog, notice: () => {}, alert: () => {}, fatal: () => {}, locked: () => false }, opts.mode ?? 'keep')
  const ml = { transcribe: async () => opts.transcript ?? '', close: () => {} }
  const h = harness({ intake, ml, ...('buttons' in opts ? { buttons: opts.buttons } : { buttons: 'durable' as const }), ...opts.harness })
  now = () => h.clock.now()
  for (const d of [PROJ, PROJ2]) {
    h.platform.dirs.add(d)
    h.agent.trusted.add(d)
  }
  h.chat.uniqueKeys = true
  const serial = new KeyedSerial()
  const onInbound = h.chat.onInbound.bind(h.chat)
  h.chat.onInbound = fn => onInbound(m => serial.run(`${m.chat.id}|${m.chat.thread ?? ''}`, () => fn(m)))
  const root = mkdtempSync(join(tmpdir(), 'btn-'))
  h.store.inboxPath = (name: string) => join(root, name)
  ;(h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }).download = async (_ref, dest) => {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, 'bytes')
  }
  await h.router.start()
  await flush()
  return { ...h, intake }
}

async function connect(h: H, pid: number, cwd: string): Promise<Session> {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: pid, cwd })
  await flush()
  const s = h.router.registry.list().find(x => x.pid === pid)
  assert.ok(s, `the session of pid ${pid} is registered`)
  return s
}
async function pass(h: H, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}
// Moves the clock without running the timers in between (a jump of days would run every sweep of those days).
const jump = (h: H, ms: number): void => { (h.clock as unknown as { t: number }).t += ms }
const row = (s: MessagesStore, n: number): InboxRow | null => s.byMessage('' as ChatId, tgMsg(n))
const got = (h: H): string[] => h.agent.sent.map(x => x.content)
const text = (h: H, t: string, n: number) => h.chat.inbound(textFrom(t, { messageId: tgMsg(n) }))
let presses = 0
// A tap; returns what the tap was answered with (undefined: answered with no text).
async function tap(h: H, data: string, message: string | number = 0): Promise<string | undefined> {
  const before = h.chat.answers.length
  await h.chat.callback({ pressId: `b${++presses}`, data, message, from: h.router.ownerId })
  await flush()
  return h.chat.answers[before]?.text
}
type Sent = H['chat']['sent'][number]
const withRows = (h: H, words: string): Sent | undefined => [...h.chat.sent].reverse().find(m => m.text.includes(words) && (m.opts?.rows ?? []).length > 0)
const dataOf = (m: Sent | undefined, label: RegExp): string => (m?.opts?.rows ?? []).flat().find(b => label.test(b.text))?.data ?? ''
const firstData = (m: Sent | undefined): string => m?.opts?.rows?.[0]?.[0]?.data ?? ''
// A router that dies right after it took a tap: the answer to the tap never returns.
function dieAtTheTap(h: H): void {
  h.chat.ackButton = () => new Promise<void>(() => {})
}
const INTERRUPTED = /^Your tap on .* was interrupted\./

// ---------- the resume list ----------

const SID = '11111111-2222-4333-8444-555555555555'
function withTranscript(h: H): void {
  const path = `${HOME}/t.jsonl`
  h.platform.files.set(path, { isFile: true, size: 1 })
  h.agent.transcripts = [{ id: SID, path, cwd: PROJ, title: 'Fix', mtime: h.clock.now() - 60_000, entrypoint: 'cli' }]
}
async function resumeList(s: MessagesStore, buttons?: 'memory' | 'durable'): Promise<{ h: H; data: string }> {
  const h = await run(s, buttons ? { buttons } : {})
  withTranscript(h)
  await text(h, '/resume', 10)
  const list = withRows(h, 'Pick a session')
  assert.ok(list, 'the list is sent')
  return { h, data: firstData(list) }
}
const resumed = (h: H): number => h.chat.texts().filter(t => t.startsWith('🔁 Resuming Fix')).length

test('resume list: a tap after a restart resumes the session, once; a second tap says Already handled', async () => {
  const s = newStore()
  const { data } = await resumeList(s)
  const h = await run(s)
  withTranscript(h)
  assert.equal(await tap(h, data), undefined)
  assert.equal(resumed(h), 1, JSON.stringify(h.chat.texts()))
  assert.equal(await tap(h, data), HANDLED)
  assert.equal(resumed(h), 1)
})

test('resume list: with buttons in memory a tap after a restart says expired, as before; a tap in the same run works twice', async () => {
  const s = newStore()
  const { h: first, data } = await resumeList(s, 'memory')
  assert.equal(await tap(first, data), undefined)
  assert.equal(await tap(first, data), undefined, 'the list is not used up in memory')
  assert.equal(s.liveButtons('resume').length, 0, 'nothing is written')
  const h = await run(s, { buttons: 'memory' })
  assert.equal(await tap(h, data), 'expired, send /resume again')
})

test('resume list: an expired list says so after a restart', async () => {
  const s = newStore()
  const { h: first, data } = await resumeList(s)
  const h = await run(s)
  jump(h, 2 * DAY)
  assert.equal(await tap(h, data), 'expired, send /resume again')
  assert.equal(resumed(h), 0)
})

test('resume list: a tap the router was killed on is told at the next start, with Do it again, which resumes once', async () => {
  const s = newStore()
  const { h: first, data } = await resumeList(s)
  dieAtTheTap(first)
  void first.chat.callback({ pressId: 'dead1', data, message: 0, from: first.router.ownerId })
  await flush()
  assert.equal(resumed(first), 0)

  const h = await run(s)
  withTranscript(h)
  await pass(h, SESSIONS_BACK_MS + 1000)
  const notice = h.chat.sent.find(m => INTERRUPTED.test(m.text))
  assert.ok(notice, JSON.stringify(h.chat.texts()))
  assert.deepEqual((notice.opts?.rows ?? []).flat().map(b => b.text), ['Do it again'])
  assert.equal(resumed(h), 0, 'nothing runs by itself')
  assert.ok(!h.chat.texts().some(t => t.includes('A restart cut off a button')), 'one notice for the tap, not two')
  assert.equal(await tap(h, firstData(notice)), undefined)
  assert.equal(resumed(h), 1)
  assert.equal(await tap(h, firstData(notice)), HANDLED)
  assert.equal(resumed(h), 1)
})

test('a tap under a lock stays refused, and the list still works after the unlock', async () => {
  const s = newStore()
  const { data } = await resumeList(s)
  const h = await run(s)
  withTranscript(h)
  setLocked(h.router, true, 'test')
  assert.equal(await tap(h, data), 'locked')
  assert.equal(resumed(h), 0)
  setLocked(h.router, false, 'test')
  assert.equal(await tap(h, data), undefined)
  assert.equal(resumed(h), 1)
})

// ---------- the opencode list ----------

function desk(attached: string[]): DeskPort {
  return {
    list: async () => [{ id: 'ses1', dir: PROJ, title: 'Desk one', updated: 0 }],
    lastText: async () => null,
    attach: async (info: { id: string }) => { attached.push(info.id) },
    detach: () => {},
    release: () => {},
  } as unknown as DeskPort
}
test('opencode list: a tap after a restart attaches the session, once; a second tap says Already handled; memory says expired', async () => {
  const s = newStore()
  const first = await run(s, { harness: { desk: desk([]) } })
  await text(first, '/oc', 10)
  const list = withRows(first, 'Pick an opencode session')
  assert.ok(list, JSON.stringify(first.chat.texts()))
  const attached: string[] = []
  const h = await run(s, { harness: { desk: desk(attached) } })
  assert.equal(await tap(h, firstData(list)), undefined)
  assert.deepEqual(attached, ['ses1'])
  assert.equal(await tap(h, firstData(list)), HANDLED)
  assert.deepEqual(attached, ['ses1'])

  const s2 = newStore()
  const m = await run(s2, { buttons: 'memory', harness: { desk: desk([]) } })
  await text(m, '/oc', 10)
  const again = await run(s2, { buttons: 'memory', harness: { desk: desk(attached) } })
  assert.equal(await tap(again, firstData(withRows(m, 'Pick an opencode session'))), 'expired, send /oc again')
  assert.deepEqual(attached, ['ses1'])
})

// ---------- addon buttons ----------

class Addons implements AddonsPort {
  readonly taps: Array<[string, string]> = []
  infos: AddonInfo[] = [{ name: 'modes', version: '1.0.0', enabled: true, running: true, status: 'running', provides: [] }]
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  list(): AddonInfo[] { return this.infos }
  async setEnabled(): Promise<string> { return '' }
  async gate(): Promise<null> { return null }
  async media(): Promise<null> { return null }
  async callback(addon: string, data: string): Promise<{ toast?: string }> {
    this.taps.push([addon, data])
    return { toast: 'ok' }
  }
}
function bridgeFor(h: H): AddonBridge {
  const db = { getAddonSetting: () => null, setAddonSetting: () => {}, addUsage: () => {}, listUsage: () => [], pruneUsage: () => {} }
  const bridge = new AddonBridge({ db: db as unknown as ConstructorParameters<typeof AddonBridge>[0]['db'], weeklyLimitPct: 99, quota: async () => null, now: () => 0 })
  bridge.attach(h.router)
  return bridge
}
async function addonButton(s: MessagesStore, buttons?: 'memory' | 'durable'): Promise<string> {
  const h = await run(s, { ...(buttons ? { buttons } : {}), harness: { addons: new Addons() } })
  await bridgeFor(h).request('modes', 'send', { text: 'answer with the token sk-secret-000', rows: [[{ text: 'Continue', data: 'c:abcd0123' }]] })
  const sent = withRows(h, 'answer')
  assert.match(firstData(sent), /^ax:/)
  return firstData(sent)
}

test('addon button: a tap after a restart reaches the addon that made it, with its data; it can be tapped again', async () => {
  const s = newStore()
  const data = await addonButton(s)
  const addons = new Addons()
  const h = await run(s, { harness: { addons } })
  assert.equal(await tap(h, data), 'ok')
  assert.equal(await tap(h, data), 'ok')
  assert.deepEqual(addons.taps, [['modes', 'c:abcd0123'], ['modes', 'c:abcd0123']])
})

test('addon button: an addon that is gone, stopped or replaced since says expired, and gets nothing; memory says expired', async () => {
  const s = newStore()
  const data = await addonButton(s)
  for (const infos of [
    [],
    [{ name: 'modes', version: '1.0.0', enabled: true, running: false, status: 'stopped', provides: [] }],
    [{ name: 'modes', version: '2.0.0', enabled: true, running: true, status: 'running', provides: [] }],
  ] as AddonInfo[][]) {
    const addons = new Addons()
    addons.infos = infos
    const h = await run(s, { harness: { addons } })
    assert.equal(await tap(h, data), 'This button has expired.')
    assert.deepEqual(addons.taps, [])
  }
  const s2 = newStore()
  const old = await addonButton(s2, 'memory')
  const addons = new Addons()
  const h = await run(s2, { buttons: 'memory', harness: { addons } })
  assert.equal(await tap(h, old), 'This button has expired.')
  assert.deepEqual(addons.taps, [])
})

test('addon button: after 24 hours it has expired', async () => {
  const s = newStore()
  const data = await addonButton(s)
  const addons = new Addons()
  const h = await run(s, { harness: { addons } })
  jump(h, DAY + 1000)
  assert.equal(await tap(h, data), 'This button has expired.')
  assert.deepEqual(addons.taps, [])
})

// ---------- the voice echo ----------

async function voiceEcho(s: MessagesStore, buttons?: 'memory' | 'durable'): Promise<H> {
  const h = await run(s, { ...(buttons ? { buttons } : {}), transcript: 'spoken words' })
  await connect(h, 4242, PROJ)
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  await flush()
  assert.ok(h.chat.texts().some(t => t.includes('🎙 "spoken words"')), JSON.stringify(h.chat.texts()))
  return h
}
test('voice echo: a tap on an old echo after a restart shows the transcript again, for 7 days; memory says expired', async () => {
  const s = newStore()
  const first = await voiceEcho(s)
  const h = await run(s)
  jump(h, 6 * DAY)
  assert.equal(await tap(h, `vt:${tgMsg(10)}:raw`, 77), undefined)
  assert.deepEqual(h.chat.edits.at(-1)?.text, '🎙 "spoken words"')
  jump(h, 2 * DAY)
  assert.equal(await tap(h, `vt:${tgMsg(10)}:raw`, 77), 'Expired.')
  assert.equal(await tap(h, `vt:${tgMsg(99)}:raw`, 77), 'Expired.', 'a message that is not a voice message of the owner')

  const s2 = newStore()
  await voiceEcho(s2, 'memory')
  const m = await run(s2, { buttons: 'memory' })
  assert.equal(await tap(m, `vt:${tgMsg(10)}:raw`, 77), 'Expired.')
})

// ---------- the session choice ----------

const ASK = 'Which session'
async function routeAsk(s: MessagesStore, buttons?: 'memory' | 'durable'): Promise<{ h: H; ask: Sent }> {
  const h = await run(s, buttons ? { buttons } : {})
  await connect(h, 4242, PROJ)
  await connect(h, 4243, PROJ2)
  await text(h, 'hello there', 10)
  const ask = [...h.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:s:/.test(b.data ?? '')))
  assert.ok(ask, JSON.stringify(h.chat.texts()))
  assert.deepEqual(got(h), [])
  return { h, ask }
}
async function again(s: MessagesStore, opts: { buttons?: 'memory' | 'durable'; second?: boolean } = {}): Promise<H> {
  const h = await run(s, opts.buttons ? { buttons: opts.buttons } : {})
  await connect(h, 4242, PROJ)
  if (opts.second !== false) await connect(h, 4243, PROJ2)
  await pass(h, SESSIONS_BACK_MS + 1000)
  return h
}

test('session choice: a pick after a restart delivers the message to the picked session, once; a second tap says Already handled', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const h = await again(s)
  const pick = dataOf(ask, /proj-two/)
  assert.equal(await tap(h, pick, ask.id), undefined)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
  assert.equal(h.agent.sent[0]?.key, h.router.registry.list().find(x => x.pid === 4243)?.key)
  assert.equal(await tap(h, pick, ask.id), HANDLED)
  assert.equal(await tap(h, dataOf(ask, /proj-btn/), ask.id), HANDLED)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
  assert.equal(row(s, 10)?.state, 'handed')
})

test('session choice: the message is never both sent on by Send now and delivered by a pick, in either order', async () => {
  for (const pickFirst of [true, false]) {
    const s = newStore()
    const { ask } = await routeAsk(s)
    const h = await again(s)
    await pass(h, 2 * SWEEP_MS)
    const late = [...h.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^lt:/.test(b.data ?? '')))
    const pick = () => tap(h, dataOf(ask, /proj-two/), ask.id)
    const drop = () => (late ? tap(h, dataOf(late, /Drop/)) : Promise.resolve('no late question'))
    if (pickFirst) {
      assert.equal(await pick(), undefined)
      if (late) assert.equal(await drop(), HANDLED)
      await pass(h, 2 * SWEEP_MS)
      assert.deepEqual(got(h), ['hello there'])
    } else if (late) {
      assert.equal(await drop(), 'Dropped')
      assert.equal(await pick(), HANDLED)
      await pass(h, 2 * SWEEP_MS)
      assert.deepEqual(got(h), [])
    }
  }
})

test('session choice: a candidate that is gone after the restart says so, the buttons are drawn again, and the pick of what is shown delivers', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const h = await again(s, { second: false })
  const answer = await tap(h, dataOf(ask, /proj-two/), ask.id)
  assert.match(answer ?? '', /proj-two.*gone/)
  await pass(h, 1000)
  assert.deepEqual(got(h), [], 'nothing is delivered to another session than the one shown')
  const redrawn = h.chat.rowEdits.filter(e => e.messageId === ask.id).at(-1)
  assert.ok(redrawn, 'the keyboard is drawn again')
  const labels = redrawn.rows.flat().map(b => b.text)
  assert.ok(labels.some(l => /proj-btn/.test(l)) && !labels.some(l => /proj-two/.test(l)), JSON.stringify(labels))
  const pick = redrawn.rows.flat().find(b => /proj-btn/.test(b.text))?.data ?? ''
  assert.equal(await tap(h, pick, ask.id), undefined)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
})

test('session choice: with buttons in memory a pick after a restart says expired, as before', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s, 'memory')
  assert.equal(s.liveButtons('route').length, 0)
  const h = await again(s, { buttons: 'memory' })
  assert.equal(await tap(h, dataOf(ask, /proj-two/), ask.id), 'expired, resend')
})

test('session choice: a pick the router was killed on right after its claim: the next start delivers the message to the picked session, once', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const mid = await again(s)
  dieAtTheTap(mid)
  // The claim is written; the router dies before it delivers.
  const send = mid.agent.sendToSession.bind(mid.agent)
  mid.agent.sendToSession = () => false
  void mid.chat.callback({ pressId: 'dead2', data: dataOf(ask, /proj-two/), message: ask.id, from: mid.router.ownerId })
  await flush()
  mid.agent.sendToSession = send
  assert.deepEqual(got(mid), [])

  // The claim moved the message's row on in the same write (sent on, to the picked session): the next start hands it over
  // by itself, once, and the old buttons are used up.
  const h = await again(s)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'], JSON.stringify(h.chat.texts()))
  assert.equal(h.agent.sent[0]?.key, h.router.registry.list().find(x => x.pid === 4243)?.key)
  assert.equal(await tap(h, dataOf(ask, /proj-two/), ask.id), HANDLED)
  assert.equal(await tap(h, dataOf(ask, /proj-btn/), ask.id), HANDLED)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
})

// A tap that is not the first one on the keyboard: New… and then a folder. The message's row goes the way it goes without a
// restart, so the question the router asked about it at the start cannot send it a second time.
async function newThenFolder(h: H, ask: Sent): Promise<string | undefined> {
  await tap(h, dataOf(ask, /New/), ask.id)
  const picker = h.chat.rowEdits.filter(e => e.messageId === ask.id).at(-1)
  assert.ok(picker, `the folder picker is drawn: ${JSON.stringify(h.chat.texts())}`)
  const folder = picker.rows.flat().find(b => /^rt:[fr]:/.test(b.data ?? ''))?.data ?? ''
  assert.ok(folder !== '', JSON.stringify(picker.rows))
  return tap(h, folder, ask.id)
}

test('session choice: New… and then a folder after a restart starts one session with the message, and the row is not left for a second delivery', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const h = await again(s)
  await pass(h, 2 * SWEEP_MS)
  const late = [...h.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^lt:/.test(b.data ?? '')))
  await newThenFolder(h, ask)
  await pass(h, 1000)
  const starts = h.agent.startedSessions.length
  assert.equal(starts, 1, `one start: ${JSON.stringify([h.chat.texts().slice(-3), h.chat.answers.slice(-2)])}`)
  const r = row(s, 10)
  assert.ok(!(r?.state === 'waiting' && r.reason === 'needs-choice') || starts === 0, `the row went on with the tap: ${JSON.stringify([r?.state, r?.reason])}`)
  if (late && starts === 1) {
    const answer = await tap(h, dataOf(late, /Send now/))
    assert.notEqual(answer, undefined, 'the old question does not send the message again')
    await pass(h, 2 * SWEEP_MS)
    assert.equal(h.agent.startedSessions.length, 1)
    assert.deepEqual(got(h), [])
  }
})

test('session choice: a start from the keyboard that the router was killed on: Do it again at the next start, and one start in all, the message not lost', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const mid = await again(s)
  await tap(mid, dataOf(ask, /New/), ask.id)
  const picker = mid.chat.rowEdits.filter(e => e.messageId === ask.id).at(-1)
  const folder = picker?.rows.flat().find(b => /^rt:[fr]:/.test(b.data ?? ''))?.data ?? ''
  assert.ok(folder !== '')
  dieAtTheTap(mid)
  void mid.chat.callback({ pressId: 'dead3', data: folder, message: ask.id, from: mid.router.ownerId })
  await flush()

  const h = await again(s)
  await pass(h, 2 * SWEEP_MS)
  const notice = h.chat.sent.find(m => INTERRUPTED.test(m.text))
  assert.ok(notice, JSON.stringify(h.chat.texts()))
  await tap(h, dataOf(notice, /Do it again/), ask.id)
  await pass(h, 1000)
  assert.equal(mid.agent.startedSessions.length + h.agent.startedSessions.length, 1, 'one start in all')
  const r = row(s, 10)
  assert.ok(r && !['dropped', 'expired', 'refused'].includes(r.state), `the message is not lost: ${JSON.stringify([r?.state, r?.reason])}`)
  await tap(h, dataOf(notice, /Do it again/), ask.id)
  await pass(h, 1000)
  assert.equal(mid.agent.startedSessions.length + h.agent.startedSessions.length, 1)
})

test('session choice with inbox "on": a pick after a restart delivers once; with inbox "shadow" the buttons stay in memory', async () => {
  const s = newStore()
  const first = await run(s, { mode: 'on' })
  await connect(first, 4242, PROJ)
  await connect(first, 4243, PROJ2)
  await text(first, 'hello there', 10)
  const ask = [...first.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:s:/.test(b.data ?? '')))
  assert.ok(ask)
  const h = await run(s, { mode: 'on' })
  await connect(h, 4242, PROJ)
  await connect(h, 4243, PROJ2)
  await pass(h, SESSIONS_BACK_MS + 1000)
  await tap(h, dataOf(ask, /proj-two/), ask.id)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
  assert.equal(await tap(h, dataOf(ask, /proj-two/), ask.id), HANDLED)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])

  const s2 = newStore()
  const sh = await run(s2, { mode: 'shadow' })
  await connect(sh, 4242, PROJ)
  await connect(sh, 4243, PROJ2)
  await text(sh, 'hello there', 10)
  const ask2 = [...sh.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:s:/.test(b.data ?? '')))
  assert.ok(ask2)
  assert.equal(s2.liveButtons('route').length, 0, 'nothing is written in shadow')
  const sh2 = await run(s2, { mode: 'shadow' })
  await connect(sh2, 4243, PROJ2)
  assert.equal(await tap(sh2, dataOf(ask2, /proj-two/), ask2.id), 'expired, resend')
  assert.deepEqual(got(sh2), [])
})

test('the keyboard of an addon button is not stripped at start', async () => {
  const s = newStore()
  const first = await run(s, { harness: { addons: new Addons() } })
  await bridgeFor(first).request('modes', 'send', { text: 'answer', rows: [[{ text: 'Continue', data: 'c:abcd0123' }]] })
  const sent = withRows(first, 'answer')
  assert.ok(sent)
  const h = await run(s, { harness: { addons: new Addons() } })
  h.store.readLiveButtons = () => JSON.stringify([{ messageId: sent.id, dm: true }, { messageId: tgMsg(999), dm: true }])
  h.chat.clearedKeyboards.length = 0
  stripStaleKeyboards(h.router)
  await pass(h, 5000)
  assert.deepEqual(h.chat.clearedKeyboards.map(c => String(c.messageId)), [String(tgMsg(999))])
})

// ---------- keyboards at start ----------

test('the keyboards of live rows are not stripped at start, for every kind; with buttons in memory they are stripped as before', async () => {
  for (const buttons of ['durable', 'memory'] as const) {
    const s = newStore()
    const { h: first, ask } = await routeAsk(s, buttons)
    withTranscript(first)
    await text(first, '/resume', 11)
    const list = withRows(first, 'Pick a session')
    assert.ok(list)
    const live = JSON.stringify([{ messageId: ask.id, dm: true }, { messageId: list.id, dm: true }, { messageId: tgMsg(999), dm: true }])
    const h = await run(s, { buttons })
    h.store.readLiveButtons = () => live
    h.chat.clearedKeyboards.length = 0
    stripStaleKeyboards(h.router)
    await pass(h, 5000)
    const cleared = h.chat.clearedKeyboards.map(c => String(c.messageId))
    // A question this start asked itself (Send now / Drop) can have the id of an old message in the fake chat: its keyboard
    // stays in both modes.
    const late = new Set(s.liveButtons('late').map(b => String(b.messageId)))
    const all = [String(ask.id), String(list.id), String(tgMsg(999))]
    if (buttons === 'durable') assert.deepEqual(cleared, [String(tgMsg(999))])
    else {
      assert.deepEqual(cleared.sort(), all.filter(id => !late.has(id)).sort())
      assert.ok(cleared.includes(String(list.id)), 'the list of the last run is stripped in memory')
    }
  }
})

// ---------- a kept entry whose text the store redacted ----------

// The store masks secrets in everything it writes, so the entry of a keyboard can hold an altered copy of the message.
const SECRET = 'hunter2-secret'
const maskedStore = (): MessagesStore => openMessages(':memory:', { next, redact: (t) => t.replaceAll(SECRET, '[redacted]') })

async function deliveredThenWrongOne(s: MessagesStore, body: string): Promise<{ h: H; reply: string | undefined; sentBefore: number }> {
  const first = await run(s)
  await connect(first, 4242, PROJ)
  await text(first, body, 10)
  await pass(first, 1000)
  assert.deepEqual(got(first), [body], JSON.stringify(first.chat.texts()))
  const note = [...first.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:w:/.test(b.data ?? '')))
  assert.ok(note, JSON.stringify(first.chat.texts()))
  const h = await again(s)
  const sentBefore = h.agent.sent.length
  await tap(h, dataOf(note, /wrong one/), note.id)
  const picker = h.chat.rowEdits.filter(e => e.messageId === note.id).at(-1)
  const pick = picker?.rows.flat().find(b => /^rt:s:/.test(b.data ?? '') && /proj-two/.test(b.text))?.data ?? ''
  const reply = pick === '' ? h.chat.answers.at(-1)?.text : await tap(h, pick, note.id)
  await pass(h, 2 * SWEEP_MS)
  return { h, reply, sentBefore }
}

test('session choice: a delivered message moved after a restart goes on as it was written when the store changed nothing in it', async () => {
  const { h, sentBefore } = await deliveredThenWrongOne(maskedStore(), 'plain words')
  assert.deepEqual(h.agent.sent.slice(sentBefore).map(x => x.content), ['plain words'], JSON.stringify(h.chat.texts()))
})

test('session choice: an entry of an earlier run never sends on a copy of the message that the store redacted: Send it again', async () => {
  const { h, reply, sentBefore } = await deliveredThenWrongOne(maskedStore(), `the key is ${SECRET} ok`)
  assert.deepEqual(h.agent.sent.slice(sentBefore).map(x => x.content), [], 'no altered copy reaches a session')
  assert.match(reply ?? '', /Send it again/)
})

test('session choice: a pick after a restart of a message the store redacted starts one session with what the open row of the message holds', async () => {
  const s = maskedStore()
  const first = await run(s)
  await connect(first, 4242, PROJ)
  await connect(first, 4243, PROJ2)
  await text(first, `the key is ${SECRET} ok`, 10)
  const ask = [...first.chat.sent].reverse().find(m => (m.opts?.rows ?? []).flat().some(b => /^rt:s:/.test(b.data ?? '')))
  assert.ok(ask, JSON.stringify(first.chat.texts()))
  const h = await again(s)
  await newThenFolder(h, ask)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.agent.startedSessions.length, 1, JSON.stringify(h.chat.texts()))
  assert.equal(row(s, 10)?.prepared?.body, 'the key is [redacted] ok')
  assert.deepEqual(got(h), [])
})

// ---------- findings of the final review ----------

const rowsOfMsg = (m: Sent | undefined): string[] => (m?.opts?.rows ?? []).flat().map(b => b.data ?? '')

test('new: text, the folder picker after a restart: a folder starts one session, once', async () => {
  const s = newStore()
  const first = await run(s)
  await text(first, 'new: hello there', 10)
  const picker = [...first.chat.sent].reverse().find(m => rowsOfMsg(m).some(d => /^rt:[fr]:/.test(d)))
  assert.ok(picker, JSON.stringify(first.chat.texts()))
  const folder = rowsOfMsg(picker).find(d => /^rt:f:/.test(d)) ?? ''
  const h = await run(s)
  assert.notEqual(await tap(h, folder, picker.id), HANDLED)
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1, JSON.stringify([h.chat.texts(), h.chat.answers]))
  assert.equal(await tap(h, folder, picker.id), HANDLED)
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1, 'no second start')
})

test('new <folder>: text, the Full / Read-only prompt after a restart: a tap starts one session, once', async () => {
  const s = newStore()
  const first = await run(s)
  await text(first, 'new proj-btn: hello there', 10)
  const prompt = [...first.chat.sent].reverse().find(m => rowsOfMsg(m).some(d => /^rt:[ml]:/.test(d)))
  assert.ok(prompt, JSON.stringify(first.chat.texts()))
  const full = rowsOfMsg(prompt).find(d => /^rt:[ml]:/.test(d)) ?? ''
  const h = await run(s)
  assert.notEqual(await tap(h, full, prompt.id), HANDLED)
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1, JSON.stringify([h.chat.texts(), h.chat.answers]))
  assert.equal(await tap(h, full, prompt.id), HANDLED)
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1, 'no second start')
})

class RoutingAddons extends Addons {
  async general(): Promise<string | null> { return null }
  async route(): Promise<{ target: { kind: 'session'; name: string }; confidence: number; reason: string; addon: string }> {
    return { target: { kind: 'session', name: 'proj-two' }, confidence: 1, reason: 'test', addon: 'router' }
  }
}

test('the confirm of the route addon after a restart: Send to delivers the message once', async () => {
  const s = newStore()
  const first = await run(s, { harness: { addons: new RoutingAddons() } })
  await connect(first, 4242, PROJ)
  await connect(first, 4243, PROJ2)
  await text(first, 'hello there', 10)
  const confirm = [...first.chat.sent].reverse().find(m => rowsOfMsg(m).some(d => /^rt:y:/.test(d)))
  assert.ok(confirm, JSON.stringify(first.chat.texts()))
  const yes = rowsOfMsg(confirm).find(d => /^rt:y:/.test(d)) ?? ''
  const h = await run(s, { harness: { addons: new RoutingAddons() } })
  await connect(h, 4242, PROJ)
  await connect(h, 4243, PROJ2)
  await pass(h, SESSIONS_BACK_MS + 1000)
  const before = got(h).length
  assert.notEqual(await tap(h, yes, confirm.id), HANDLED)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h).slice(before), ['hello there'], JSON.stringify([h.chat.texts(), h.chat.answers]))
  assert.notEqual(await tap(h, yes, confirm.id), undefined, 'the second tap is refused')
  await pass(h, 2 * SWEEP_MS)
  assert.equal(got(h).length, before + 1)
})

test('session choice: a pick the router was killed on that the next start delivers by itself is not also told as interrupted', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const mid = await again(s)
  // The kill right after the write of the claim (press:after-claim): the claim and the move of the message's row are
  // written, the end of the tap is not.
  const data = dataOf(ask, /proj-two/)
  const [, , id, idx] = data.split(':')
  const b = s.buttonBy('route', id ?? '')
  const target = (b?.payload as { v: { candidates: SessionRef[] } }).v.candidates[Number(idx)]
  const msg = row(s, 10)
  assert.ok(b && target && msg)
  const now = mid.clock.now()
  assert.equal(s.claim(b.id, data, 'dead5', now, tx => {
    tx.patch(msg.id, { target }, now)
    tx.apply(msg.id, { event: { t: 'send-now' }, set: { askedAt: null } }, now)
  }), true)
  const h = await again(s)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'], JSON.stringify(h.chat.texts()))
  assert.equal(h.chat.texts().filter(t => INTERRUPTED.test(t)).length, 0, JSON.stringify(h.chat.texts()))
  assert.equal(await tap(h, data, ask.id), HANDLED)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), ['hello there'])
})

test('a session question that expires in the run that asked it: the keyboard says so, its button row ends, and the message no longer waits', async () => {
  const s = newStore()
  const { h, ask } = await routeAsk(s)
  assert.equal(row(s, 10)?.reason, 'needs-choice')
  jump(h, ROUTE_PENDING_TTL_MS + 1000)
  await pass(h, 2 * SWEEP_MS)
  assert.match(h.chat.rowEdits.filter(e => e.messageId === ask.id).at(-1)?.text ?? '', /expired/)
  assert.equal(s.liveButtons('route').length, 0)
  assert.notEqual(row(s, 10)?.state, 'waiting', JSON.stringify(row(s, 10)))
})

test('a session question of an earlier run that expires: its keyboard gets the expiry edit and its button row ends', async () => {
  const s = newStore()
  const { ask } = await routeAsk(s)
  const h = await again(s)
  jump(h, ROUTE_PENDING_TTL_MS + 1000)
  await pass(h, 2 * SWEEP_MS)
  const edit = h.chat.rowEdits.filter(e => e.messageId === ask.id).at(-1)
  assert.match(edit?.text ?? '', /expired/, JSON.stringify(h.chat.rowEdits))
  assert.deepEqual(edit?.rows, [])
  assert.equal(s.liveButtons('route').length, 0)
  assert.equal(await tap(h, dataOf(ask, /proj-two/), ask.id), 'expired, resend')
  assert.deepEqual(got(h), [])
})

test('inbox "shadow": an expired session question no longer waits, and /pending does not list it', async () => {
  const s = newStore()
  const h = await run(s, { mode: 'shadow', buttons: 'memory' })
  await connect(h, 4242, PROJ)
  await connect(h, 4243, PROJ2)
  await text(h, 'hello there', 10)
  assert.equal(row(s, 10)?.reason, 'needs-choice')
  jump(h, ROUTE_PENDING_TTL_MS + 1000)
  await pass(h, 2 * SWEEP_MS)
  assert.notEqual(row(s, 10)?.state, 'waiting')
  await text(h, '/pending', 11)
  await flush()
  assert.equal(h.chat.texts().at(-1), 'No open messages.', JSON.stringify(h.chat.texts().slice(-3)))
})

test('the keyboard of a voice echo with a toggle is not stripped at start while the echo can still be read; in memory it is', async () => {
  for (const buttons of ['durable', 'memory'] as const) {
    const s = newStore()
    const first = await voiceEcho(s, buttons)
    const m = { ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice' as const, fileRef: 'v10' }
    await sendVoiceEcho(first.router, m, { raw: 'spoken wrds', clean: 'spoken words', unpolished: false })
    const echo = [...first.chat.sent].reverse().find(x => rowsOfMsg(x).some(d => /^vt:/.test(d)))
    assert.ok(echo)
    const h = await run(s, { buttons })
    h.store.readLiveButtons = () => JSON.stringify([{ messageId: echo.id, dm: true }, { messageId: tgMsg(999), dm: true }])
    h.chat.clearedKeyboards.length = 0
    stripStaleKeyboards(h.router)
    await pass(h, 5000)
    const cleared = h.chat.clearedKeyboards.map(c => String(c.messageId))
    assert.equal(cleared.includes(String(echo.id)), buttons === 'memory', JSON.stringify(cleared))
    if (buttons === 'durable') {
      // Past the 7 days the echo cannot be read any more, and its keyboard goes at the next start.
      const late = await run(s, { buttons })
      jump(late, 8 * DAY)
      late.store.readLiveButtons = () => JSON.stringify([{ messageId: echo.id, dm: true }])
      late.chat.clearedKeyboards.length = 0
      stripStaleKeyboards(late.router)
      await pass(late, 5000)
      assert.deepEqual(late.chat.clearedKeyboards.map(c => String(c.messageId)), [String(echo.id)])
    }
  }
})

test('with buttons in memory an addon button does not read the list of addons when it is made', async () => {
  class Counting extends Addons {
    lists = 0
    list(): AddonInfo[] {
      this.lists++
      return this.infos
    }
  }
  for (const buttons of ['memory', 'durable'] as const) {
    const addons = new Counting()
    const h = await run(newStore(), { buttons, harness: { addons } })
    const bridge = bridgeFor(h)
    addons.lists = 0
    await bridge.request('modes', 'send', { text: 'answer', rows: [[{ text: 'A', data: 'a' }, { text: 'B', data: 'b' }]] })
    if (buttons === 'memory') assert.equal(addons.lists, 0)
    else assert.ok(addons.lists > 0, 'durable keeps the version')
  }
})
