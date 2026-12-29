// Mode "keep", failures (spawn.ts, deliver.ts, handlers/late.ts): a start, a transcription or a download that fails keeps
// the message with Retry / Drop. And what the owner sees when a kept message cannot go on by a tap.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { KeyedSerial } from '../src/adapters/chat/telegram.ts'
import type { ChatId } from '../src/brain/chat-types.ts'
import { AUTO_DELIVER_MS, next } from '../src/brain/inbox.ts'
import type { InboxView, MessagesStore, WaitReason } from '../src/brain/messages-types.ts'
import type { Session } from '../src/brain/sessions.ts'
import { INBOX_KEEP_MS, pruneInbox } from '../src/router/deliver.ts'
import { setLocked } from '../src/router/handlers/socket.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { SESSIONS_BACK_MS } from '../src/router/replay.ts'
import { SPAWN_TIMEOUT_MS, SWEEP_MS } from '../src/router/shared.ts'
import { SPAWN_FLUSH_DELAY_MS } from '../src/router/state.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${process.env.HOME ?? '/home'}/proj-keep`
const NAME = 'proj-keep'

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

async function run(s: MessagesStore, mode: IntakeMode = 'keep') {
  let now = (): number => 0
  const intake = makeIntake(s, { now: () => now(), log: storeLog, notice: () => {}, alert: () => {}, fatal: () => {} }, mode)
  const transcripts: Array<string | Error> = []
  let transcribed = 0
  const ml = {
    transcribe: async (): Promise<string> => {
      const t = transcripts[Math.min(transcribed++, transcripts.length - 1)] ?? ''
      if (t instanceof Error) throw t
      return t
    },
    close: () => {},
  }
  const h = harness({ intake, ml })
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
  // Downloads write a real file, or fail while `downloads.fail` is set.
  const root = mkdtempSync(join(tmpdir(), 'keepf-'))
  h.store.inboxPath = (name: string) => join(root, name)
  const downloads = { fail: false, dests: [] as string[] }
  ;(h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }).download = async (_ref, dest) => {
    if (downloads.fail) throw new Error('network gone')
    downloads.dests.push(dest)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, 'bytes')
  }
  await h.router.start()
  await flush()
  return { ...h, intake, away, transcripts, downloads, transcribedCount: () => transcribed }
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

const row = (s: MessagesStore, n: number) => s.byMessage('' as ChatId, tgMsg(n))
const got = (h: H): string[] => h.agent.sent.map(x => x.content)
const said = (h: H, text: string): number => h.chat.texts().filter(t => t.includes(text)).length
const text = (h: H, t: string, n: number) => h.chat.inbound(textFrom(t, { messageId: tgMsg(n) }))
const voice = (h: H, n: number) => h.chat.inbound({ ...textFrom('', { messageId: tgMsg(n) }), kind: 'voice', fileRef: `v${n}` })

// The buttons of the newest notice with these words, as [label, data].
function buttons(h: H, words: string): Array<[string, string]> {
  const m = [...h.chat.sent].reverse().find(x => x.text.includes(words))
  return (m?.opts?.rows ?? []).flat().map(b => [b.text, b.data ?? ''])
}
const labels = (h: H, words: string): string[] => buttons(h, words).map(b => b[0])
let presses = 0
const tap = (h: H, data: string) => h.chat.callback({ pressId: `p${++presses}`, data, message: 0, from: h.router.ownerId })

// The state function: the new waits, and that nothing else opened.
const view = (state: InboxView['state'], reason: WaitReason | null = null): InboxView =>
  ({ state, reason, step: null, receivedAt: 0, lateOk: false, askedAt: null, kind: 'message', prepared: null, target: null })

test('state function: a start refused before it began waits from prepared (from routed only by way of starting), and a file may fail after the routing', () => {
  const table: Array<[InboxView, WaitReason, boolean]> = [
    [view('prepared'), 'start-failed', true],
    [view('routed'), 'start-failed', false],
    [view('waiting', 'starting'), 'start-failed', true],
    [view('received'), 'start-failed', false],
    [view('waiting', 'needs-choice'), 'start-failed', false],
    [view('routed'), 'download-failed', true],
    [view('routed'), 'transcription-failed', true],
    [view('prepared'), 'download-failed', true],
    [view('prepared'), 'transcription-failed', true],
    [view('handed'), 'start-failed', false],
    [view('waiting', 'start-failed'), 'not-connected', false],
  ]
  for (const [from, reason, ok] of table) {
    assert.equal(next(from, { t: 'wait', reason }, 0).ok, ok, `${from.state}${from.reason ? `(${from.reason})` : ''} -> ${reason}`)
  }
})

test('a start that fails keeps both queued messages, each with Retry / Drop, and says of none that it was not delivered', async () => {
  const s = newStore()
  const h = await run(s)
  await text(h, `new ${NAME} @claude: one`, 10)
  await text(h, `new ${NAME} @claude: two`, 11)
  assert.equal(row(s, 10)?.reason, 'starting')
  await pass(h, SPAWN_TIMEOUT_MS + 1000)
  for (const n of [10, 11]) {
    assert.equal(row(s, n)?.state, 'waiting')
    assert.equal(row(s, n)?.reason, 'start-failed')
    assert.equal(row(s, n)?.target?.cwd, PROJ)
    assert.deepEqual(row(s, n)?.target?.start, { profile: 'claude', readOnly: false })
  }
  assert.equal(said(h, `${NAME} did not start:`), 2, JSON.stringify(h.chat.texts()))
  assert.deepEqual(labels(h, `${NAME} did not start:`), ['Retry', 'Drop'])
  assert.equal(said(h, "wasn't delivered"), 0)
  assert.equal(said(h, "weren't delivered"), 0)
  assert.ok(!h.audit.events.some(e => e.event === 'inbound_outcome' && e.outcome === 'failed'), 'no message ends as failed')
  assert.deepEqual(got(h), [])
})

test('Retry of both messages of a failed start starts once, with the rights of the row, and delivers both in order', async () => {
  const s = newStore()
  const h = await run(s)
  await text(h, `new ${NAME} @claude: one`, 10)
  await text(h, `new ${NAME} @claude: two`, 11)
  await pass(h, SPAWN_TIMEOUT_MS + 1000)
  const notices = h.chat.sent.filter(m => m.text.includes('did not start:'))
  assert.equal(notices.length, 2)
  const starts = h.agent.startedSessions.length
  for (const m of notices) await tap(h, (m.opts?.rows ?? [])[0]?.[0]?.data ?? '')
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, starts + 1, 'one new start for both')
  assert.equal(row(s, 10)?.reason, 'starting')
  assert.equal(row(s, 11)?.reason, 'starting')
  await connect(h, 777, { spawnToken: h.agent.spawnTokens[h.agent.spawnTokens.length - 1] })
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['one', 'two'])
  assert.equal(row(s, 10)?.state, 'handed')
  assert.equal(row(s, 11)?.state, 'handed')
})

test('a Retry that fails again asks again with a new button; the old one says Already handled; Drop ends it', async () => {
  const s = newStore()
  const h = await run(s)
  await text(h, `new ${NAME} @claude: one`, 10)
  await pass(h, SPAWN_TIMEOUT_MS + 1000)
  const [first] = buttons(h, 'did not start:')
  await tap(h, first?.[1] ?? '')
  await pass(h, SPAWN_TIMEOUT_MS + 1000)
  assert.equal(said(h, 'did not start:'), 2, JSON.stringify(h.chat.texts()))
  const [again, drop] = buttons(h, 'did not start:')
  assert.notEqual(again?.[1], first?.[1], 'a new button')
  assert.equal(row(s, 10)?.reason, 'start-failed')
  const acks = h.chat.answers.length
  await tap(h, first?.[1] ?? '')
  assert.equal(h.chat.answers[acks]?.text, 'Already handled.')
  await tap(h, drop?.[1] ?? '')
  assert.equal(row(s, 10)?.state, 'dropped')
})

test('a start that is refused before it begins (the session cap) keeps the message with Retry / Drop, and Retry starts it', async () => {
  const s = newStore()
  const h = await run(s)
  const cap = h.router as unknown as { maxSpawnedSessions: number }
  const max = cap.maxSpawnedSessions
  cap.maxSpawnedSessions = 0
  await text(h, `new ${NAME} @claude: one`, 10)
  assert.equal(row(s, 10)?.reason, 'start-failed', JSON.stringify(h.chat.texts()))
  assert.deepEqual(row(s, 10)?.target?.start, { profile: 'claude', readOnly: false })
  assert.equal(said(h, `${NAME} did not start: 0 router-started sessions are already running.`), 1)
  assert.equal(said(h, 'Not starting'), 0)
  assert.deepEqual(labels(h, 'did not start:'), ['Retry', 'Drop'])
  // A Retry that is refused again asks again: the message still waits.
  await tap(h, buttons(h, 'did not start:')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(row(s, 10)?.reason, 'start-failed')
  assert.equal(said(h, 'did not start:'), 2)
  cap.maxSpawnedSessions = max
  await tap(h, buttons(h, 'did not start:')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(h.agent.startedSessions.length, 1)
  await connect(h, 777, { spawnToken: h.agent.spawnTokens[0] })
  await pass(h, SPAWN_FLUSH_DELAY_MS)
  assert.deepEqual(got(h), ['one'])
})

test('a transcription that fails keeps the audio; Retry transcribes the file on disk and routes by the transcript', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.transcripts.push(new Error('worker down'), `to ${NAME}: spoken words`)
  await voice(h, 10)
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'transcription-failed')
  assert.equal(said(h, 'Could not transcribe: worker down'), 1, JSON.stringify(h.chat.texts()))
  assert.deepEqual(labels(h, 'Could not transcribe'), ['Retry', 'Drop'])
  const audio = row(s, 10)?.files[0]?.path ?? ''
  assert.ok(existsSync(audio), 'the audio is kept')
  assert.equal(h.downloads.dests.length, 1)
  await tap(h, buttons(h, 'Could not transcribe')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(h.downloads.dests.length, 1, 'the file on disk is used')
  assert.equal(h.transcribedCount(), 2)
  assert.equal(got(h).length, 1)
  assert.match(got(h)[0] ?? '', /spoken words/)
  assert.doesNotMatch(got(h)[0] ?? '', /to proj-keep/, 'routed by its prefix, as a new one would be')
  assert.equal(row(s, 10)?.state, 'handed')
  assert.equal(existsSync(audio), false, 'the audio goes once the transcript is there')
})

test('Drop on a failed transcription ends the message and deletes the audio; a second tap says Already handled', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.transcripts.push(new Error('worker down'))
  await voice(h, 10)
  const audio = row(s, 10)?.files[0]?.path ?? ''
  assert.ok(existsSync(audio))
  const drop = buttons(h, 'Could not transcribe')[1]?.[1] ?? ''
  await tap(h, drop)
  assert.equal(row(s, 10)?.state, 'dropped')
  assert.equal(existsSync(audio), false)
  const acks = h.chat.answers.length
  await tap(h, drop)
  assert.equal(h.chat.answers[acks]?.text, 'Already handled.')
})

test('Retry of a failed transcription while locked: the tap is refused, nothing is transcribed or sent, and the message still waits; after the unlock Retry works', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.transcripts.push(new Error('worker down'), `to ${NAME}: spoken words`)
  await voice(h, 10)
  const retry = buttons(h, 'Could not transcribe')[0]?.[1] ?? ''
  setLocked(h.router, true, 'test')
  const before = h.chat.answers.length
  await tap(h, retry)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.chat.answers[before]?.text, 'locked')
  assert.equal(h.transcribedCount(), 1, 'nothing is transcribed while locked')
  assert.deepEqual(got(h), [], 'the lock is not passed')
  assert.equal(row(s, 10)?.state, 'waiting', 'and the message is not lost to it')
  assert.equal(row(s, 10)?.reason, 'transcription-failed')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.transcribedCount(), 1, 'the unlock retries nothing by itself')
  await tap(h, retry)
  await pass(h, 1000)
  assert.equal(h.transcribedCount(), 2)
  assert.equal(got(h).length, 1)
  assert.match(got(h)[0] ?? '', /spoken words/)
  assert.equal(row(s, 10)?.state, 'handed')
})

// The lock comes between the tap and the work: the tap was taken, the router is locked before the message goes on.
test('a Retry that was tapped just before the lock: nothing is transcribed while locked or by the unlock; the message waits as locked and is asked about after it', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.transcripts.push(new Error('worker down'), `to ${NAME}: spoken words`)
  await voice(h, 10)
  const retry = buttons(h, 'Could not transcribe')[0]?.[1] ?? ''
  // The message is put back into the queue by the tap, and the lock is set before the queue reaches it.
  const requeue = h.chat.requeue.bind(h.chat)
  h.chat.requeue = m => { setLocked(h.router, true, 'test'); requeue(m) }
  await tap(h, retry)
  h.chat.requeue = requeue
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.transcribedCount(), 1, 'nothing is transcribed while locked')
  assert.deepEqual(got(h), [], 'the lock is not passed')
  assert.equal(row(s, 10)?.state, 'waiting', 'and the message is not lost to it')
  assert.equal(row(s, 10)?.reason, 'locked')
  setLocked(h.router, false, 'test')
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.transcribedCount(), 1, 'the unlock sends nothing on by itself')
  assert.deepEqual(got(h), [])
  await tap(h, buttons(h, 'came in while the bot was locked')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(h.transcribedCount(), 2)
  assert.equal(got(h).length, 1)
  assert.equal(row(s, 10)?.state, 'handed')
})

test('a kept message with its session is not handed over while locked, by a wake, a sweep or a tap; Send now after the unlock delivers', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello`, 10)
  await text(h, `to ${NAME}: young`, 11)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  await text(h, `to ${NAME}: newest`, 12)
  setLocked(h.router, true, 'test')
  await back(h, ses)
  const sendNow = buttons(h, 'still not connected')[0]?.[1] ?? ''
  await tap(h, sendNow)
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'the lock is not passed')
  for (const n of [10, 11, 12]) assert.equal(row(s, n)?.state, 'waiting')
  setLocked(h.router, false, 'test')
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['newest'], 'the one under 10 minutes goes by itself; the old ones wait for the tap')
  await tap(h, sendNow)
  await pass(h, 1000)
  assert.deepEqual(got(h), ['newest', 'young'], 'the notice tapped is the one of the second message')
  assert.equal(row(s, 10)?.state, 'waiting', 'the first still waits for its own tap')
})

// A lock set while the message is sent on by a tap: the lock check on that path keeps the message.
test('Send now tapped just before the lock: the message is not handed over while locked and is not lost', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello`, 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  await back(h, ses)
  const requeue = h.chat.requeue.bind(h.chat)
  h.chat.requeue = m => { setLocked(h.router, true, 'test'); requeue(m) }
  await tap(h, buttons(h, 'still not connected')[0]?.[1] ?? '')
  h.chat.requeue = requeue
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(got(h), [], 'the lock is not passed')
  assert.equal(row(s, 10)?.state, 'waiting')
  setLocked(h.router, false, 'test')
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['hello'], 'it was sent on by the owner, so it goes on at the unlock')
})

test('Retry of a failed transcription, then a crash right after the claim: the next start goes on with it, handed over once', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  first.transcripts.push(new Error('worker down'))
  await voice(first, 10)
  const retry = buttons(first, 'Could not transcribe')[0]?.[1] ?? ''
  // The claim is written, and the router dies before the message goes on.
  first.chat.requeue = () => {}
  await tap(first, retry)
  assert.equal(first.transcribedCount(), 1)

  const h = await run(s)
  h.transcripts.push(`to ${NAME}: spoken words`)
  await connect(h)
  await pass(h, SESSIONS_BACK_MS + 2000)
  assert.equal(h.transcribedCount(), 1, 'transcribed once in this start')
  assert.equal(got(h).length, 1, JSON.stringify(h.chat.texts()))
  assert.match(got(h)[0] ?? '', /spoken words/)
  assert.equal(row(s, 10)?.state, 'handed')
  const acks = h.chat.answers.length
  await tap(h, retry)
  await pass(h, 2000)
  assert.equal(h.chat.answers[acks]?.text, 'Already handled.')
  assert.equal(got(h).length, 1, 'the old button does nothing more')
})

test('a download that fails keeps the message; Retry downloads again and delivers', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.downloads.fail = true
  await h.chat.inbound({ ...textFrom(`to ${NAME}: look`, { messageId: tgMsg(10) }), kind: 'photo', fileRef: 'f10' })
  assert.equal(row(s, 10)?.reason, 'download-failed', JSON.stringify(h.chat.texts()))
  assert.equal(said(h, 'Could not download: network gone'), 1)
  assert.deepEqual(labels(h, 'Could not download'), ['Retry', 'Drop'])
  h.downloads.fail = false
  await tap(h, buttons(h, 'Could not download')[0]?.[1] ?? '')
  await pass(h, 1000)
  assert.equal(got(h).length, 1)
  assert.equal(row(s, 10)?.state, 'handed')
})

test('"no speech detected" stays final', async () => {
  const s = newStore()
  const h = await run(s)
  await connect(h)
  h.transcripts.push('')
  await voice(h, 10)
  assert.equal(said(h, 'no speech detected'), 1)
  assert.notEqual(row(s, 10)?.state, 'waiting')
})

for (const mode of ['shadow', 'on'] as const) {
  test(`with inbox "${mode}" a failed transcription and a failed start keep today's texts, and the audio is deleted`, async () => {
    const s = newStore()
    const h = await run(s, mode)
    await connect(h)
    h.transcripts.push(new Error('worker down'))
    await voice(h, 10)
    assert.equal(said(h, 'transcription failed: worker down'), 1)
    assert.equal(said(h, 'Could not transcribe'), 0)
    assert.equal(existsSync(h.downloads.dests[0] ?? ''), false, 'the audio is deleted as today')
    assert.notEqual(row(s, 10)?.state, 'waiting')
    await text(h, `new other @claude: one`, 11)
    h.platform.dirs.add(`${process.env.HOME ?? '/home'}/other`)
    await text(h, `new ${NAME} @claude: one`, 12)
    await pass(h, SPAWN_TIMEOUT_MS + 1000)
    assert.equal(said(h, "didn't start:"), 1, JSON.stringify(h.chat.texts()))
    assert.equal(said(h, "The message wasn't delivered."), 1)
    assert.equal(said(h, 'did not start:'), 0)
  })
}

test('pruneInbox never removes a file that it is told an open row names', () => {
  const root = mkdtempSync(join(tmpdir(), 'prune-'))
  const kept = join(root, 'kept.oga')
  const old = join(root, 'old.oga')
  writeFileSync(kept, 'a')
  writeFileSync(old, 'a')
  const long = new Date(Date.now() - 2 * INBOX_KEEP_MS)
  utimesSync(kept, long, long)
  utimesSync(old, long, long)
  pruneInbox(root, Date.now(), INBOX_KEEP_MS, new Set([kept]))
  assert.equal(existsSync(kept), true)
  assert.equal(existsSync(old), false)
})

// Review of WP7, point 2: a session started at the desk has no known rights. After a resume it is another process with
// the same backend session, so the rights can never be matched: Send now must not ask the same question for ever.
test('Send now for a session that cannot be matched with its rights shows the route buttons with Drop; the pick delivers', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  ses.backendSessionId = 'conv-1'
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello`, 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const sendNow = buttons(h, 'still not connected')[0]?.[1] ?? ''
  // The conversation is resumed at the desk: a new process, the same backend session, rights unknown.
  h.agent.disconnect([...h.agent.sessions.values()][0] as FakeConn)
  const resumed = await connect(h, 5151)
  resumed.backendSessionId = 'conv-1'
  await tap(h, sendNow)
  await pass(h, 1000)
  assert.deepEqual(got(h), [], 'nothing is guessed')
  assert.equal(row(s, 10)?.state, 'waiting')
  assert.equal(row(s, 10)?.reason, 'needs-choice')
  const rows = buttons(h, 'Which one?')
  assert.ok(rows.some(b => b[1].startsWith('rt:s:')), `a session button: ${JSON.stringify(h.chat.texts())}`)
  assert.ok(rows.some(b => b[0] === 'Drop' && b[1].startsWith('lt:')), 'Drop is there')
  await tap(h, rows.find(b => b[1].startsWith('rt:s:'))?.[1] ?? '')
  await pass(h, 1000)
  assert.deepEqual(got(h), ['hello'])
  assert.equal(row(s, 10)?.state, 'handed')
})

test('Drop under the route buttons of a kept message ends it, and a pick after that sends nothing', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  ses.backendSessionId = 'conv-1'
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello`, 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const sendNow = buttons(h, 'still not connected')[0]?.[1] ?? ''
  h.agent.disconnect([...h.agent.sessions.values()][0] as FakeConn)
  const resumed = await connect(h, 5151)
  resumed.backendSessionId = 'conv-1'
  await tap(h, sendNow)
  await pass(h, 1000)
  const rows = buttons(h, 'Which one?')
  await tap(h, rows.find(b => b[0] === 'Drop')?.[1] ?? '')
  assert.equal(row(s, 10)?.state, 'dropped')
  await tap(h, rows.find(b => b[1].startsWith('rt:s:'))?.[1] ?? '')
  await pass(h, 1000)
  assert.deepEqual(got(h), [])
})

// Review of WP7, point 3.
test('a Send-now message whose session leaves before the hand-over gets a line with a Drop button, and still arrives later', async () => {
  const s = newStore()
  const h = await run(s)
  const ses = await connect(h)
  h.away.add(String(ses.key))
  await text(h, `to ${NAME}: hello`, 10)
  await pass(h, AUTO_DELIVER_MS + SWEEP_MS)
  const sendNow = buttons(h, 'still not connected')[0]?.[1] ?? ''
  // The session is back for the tap, and refuses the hand-over itself.
  h.away.delete(String(ses.key))
  const sendTo = h.agent.sendToSession
  h.agent.sendToSession = () => false
  await tap(h, sendNow)
  await pass(h, 1000)
  assert.equal(row(s, 10)?.reason, 'not-connected')
  assert.equal(row(s, 10)?.lateOk, true)
  const line = [...h.chat.sent].reverse().find(m => m.text.includes('I keep your message'))
  assert.ok(line, JSON.stringify(h.chat.texts()))
  assert.deepEqual((line.opts?.rows ?? []).flat().map(b => b.text), ['Drop'])
  h.agent.sendToSession = sendTo
  await pass(h, SWEEP_MS)
  assert.deepEqual(got(h), ['hello'])
})
