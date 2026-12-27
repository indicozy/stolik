// The step of an update (the side effect about to run) and its files are kept in the message store, so a later start can
// tell what was in progress. Nothing is replayed here: the store only records.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import type { ChatId } from '../src/brain/chat-types.ts'
import { atRestart, next } from '../src/brain/inbox.ts'
import type { InboxRow, MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake } from '../src/router/intake.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const T0 = 1_800_000_000_000
const HOME_GROUP = -1001234567890

function intakeFor(s: MessagesStore) {
  return makeIntake(s, { now: () => T0, log: () => {}, notice: () => {}, alert: () => {}, fatal: () => {} })
}

function rowsOf(s: MessagesStore): InboxRow[] {
  const out: InboxRow[] = []
  for (let id = 1; ; id++) {
    const r = s.get(id)
    if (r === null) break
    out.push(r)
  }
  return out
}

const rowOf = (s: MessagesStore, n: number) => rowsOf(s).find((r) => r.messageId === tgMsg(n))
const stepOf = (s: MessagesStore, n: number): string | null => rowOf(s, n)?.step ?? null

// A router with an intake on a memory store, started. The probes are the test's.
async function withIntake(opts: { addons?: Parameters<typeof harness>[0]['addons']; group?: number | null } = {}) {
  const s = openMessages(':memory:', { next, now: () => T0 })
  const intake = intakeFor(s)
  const h = harness({ intake, addons: opts.addons, groupId: opts.group == null ? null : tgChat(opts.group) })
  await h.router.start()
  return { s, intake, ...h }
}

// A live session in the folder, so a plain message is routed to it.
function registerSession(h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, proj: string) {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: proj })
}

// Downloads that write a real file, into a real inbox folder. `fail` makes one throw after its bytes are on disk.
function realDownloads(h: Pick<ReturnType<typeof harness>, 'chat' | 'store'>, bytes: string, fail: (n: number) => boolean = () => false): string[] {
  const root = mkdtempSync(join(tmpdir(), 'steps-'))
  h.store.inboxPath = (name: string) => join(root, name)
  const dests: string[] = []
  ;(h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }).download = async (_ref, dest) => {
    dests.push(dest)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, bytes)
    if (fail(dests.length)) throw new Error('network gone')
  }
  return dests
}

test('the step is on disk while the session takes the message, and it is gone after', async () => {
  const h = await withIntake()
  const PROJ = `${process.env.HOME ?? '/home'}/proj-deliver`
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  registerSession(h, PROJ)
  await flush()
  const seen: Array<string | null> = []
  const send = h.agent.sendToSession.bind(h.agent)
  h.agent.sendToSession = (key, content, meta) => {
    seen.push(stepOf(h.s, 10))
    return send(key, content, meta)
  }
  await h.chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  assert.ok(seen.length > 0, 'the session was given the message')
  assert.equal(seen[0], 'deliver')
  assert.equal(stepOf(h.s, 10), null, 'the step is cleared once the message is handed')
})

test('a message for a starting session keeps the step spawn while it waits', async () => {
  const h = await withIntake({ group: HOME_GROUP })
  const PROJ = `${process.env.HOME ?? '/home'}/proj-spawn`
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  const seen: Array<string | null> = []
  const start = h.agent.startSession.bind(h.agent)
  h.agent.startSession = async (spec) => {
    seen.push(stepOf(h.s, 60))
    return start(spec)
  }
  registerSession(h, PROJ)
  await flush()
  const topic = { kind: 'home' as const, id: tgChat(HOME_GROUP), thread: tgThread(100) }
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topic }))
  await flush()
  assert.deepEqual(seen.slice(0, 1), ['spawn'], 'the first message of the start has the step while the session starts')
  const row = rowOf(h.s, 60)
  assert.deepEqual([row?.state, row?.reason, row?.step], ['waiting', 'starting', 'spawn'])
})

test('a read-only command has a step atRestart replays, and a changing one is interrupted', async () => {
  const h = await withIntake()
  const seen: Array<string | null> = []
  const list = h.router.registry.list.bind(h.router.registry)
  h.router.registry.list = (...a: Parameters<typeof list>) => {
    seen.push(stepOf(h.s, 10))
    return list(...a)
  }
  await h.chat.inbound(textFrom('/list', { messageId: tgMsg(10) }))
  assert.ok(seen.includes('command:/list'), `the step was on disk while /list ran (saw ${JSON.stringify(seen)})`)
  assert.equal(stepOf(h.s, 10), null, 'the step is gone after the command')
  const base = { state: 'routed' as const, reason: null, receivedAt: T0, kind: 'text' as const, lateOk: false }
  assert.equal(atRestart({ ...base, step: 'command:/list' }, T0, false), 'replay')
  assert.equal(atRestart({ ...base, step: 'command:/close' }, T0, false), 'interrupted')
})

test('a plain message asked to an addon has no step', async () => {
  const seen: Array<string | null> = []
  const addons = {
    start: async () => {}, stop: async () => {}, list: () => [], setEnabled: async () => null,
    general: async (text: string) => {
      seen.push(stepOf(h.s, 10))
      return text.startsWith('todo:') ? 'saved' : null
    },
  }
  const h = await withIntake({ addons: addons as never })
  await h.chat.inbound(textFrom('hello there', { messageId: tgMsg(10) }))
  assert.deepEqual(seen, [null])
})

test('a prefix has its step while it runs', async () => {
  const seen: Array<string | null> = []
  let h: Awaited<ReturnType<typeof withIntake>> | null = null
  const addons = {
    start: async () => {}, stop: async () => {}, list: () => [], setEnabled: async () => null,
    general: async () => {
      seen.push(stepOf(h!.s, 10))
      return null
    },
  }
  h = await withIntake({ addons: addons as never })
  await h.chat.inbound(textFrom('note: buy milk', { messageId: tgMsg(10) }))
  assert.deepEqual(seen, ['prefix:note'])
  assert.equal(stepOf(h.s, 10), null)
})

test('a message a session takes keeps its files, and a failed download leaves no file and no .part', async () => {
  const h = await withIntake()
  const PROJ = `${process.env.HOME ?? '/home'}/proj-files`
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  registerSession(h, PROJ)
  await flush()
  const dests = realDownloads(h, 'bytes', (n) => n === 2)
  const photo = (n: number) => ({ ...textFrom('', { messageId: tgMsg(n) }), kind: 'photo' as const, fileRef: `f${n}` })
  await h.chat.inbound(photo(10))
  const ok = rowOf(h.s, 10)
  assert.equal(ok?.files.length, 1)
  assert.equal(ok?.files[0]?.kind, 'photo')
  assert.ok(existsSync(ok?.files[0]?.path ?? ''), 'the file the row names is on disk')
  await h.chat.inbound(photo(11))
  assert.equal(dests.length, 2)
  assert.match(dests[1] ?? '', /\.part$/, 'the bytes go to a name that is not the file')
  assert.equal(existsSync(dests[1] ?? ''), false, 'a failed download leaves no .part')
  assert.equal(existsSync((dests[1] ?? '').replace(/\.part$/, '')), false, 'and no file')
  assert.deepEqual(rowOf(h.s, 11)?.files, [], 'the row names no file')
})

test('a voice note keeps its audio file before the transcription, and its raw transcript after', async () => {
  const h = await withIntake()
  const PROJ = `${process.env.HOME ?? '/home'}/proj-voice`
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  registerSession(h, PROJ)
  await flush()
  realDownloads(h, 'audio')
  const router = h.router as unknown as { ml: { transcribe: (p: string) => Promise<string> } }
  const during: Array<{ files: number; raw: string | null }> = []
  router.ml.transcribe = async () => {
    const r = rowOf(h.s, 10)
    during.push({ files: r?.files.length ?? 0, raw: r?.transcriptRaw ?? null })
    return 'hello from voice'
  }
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'voice', fileRef: 'v10' })
  assert.deepEqual(during, [{ files: 1, raw: null }])
  const row = rowOf(h.s, 10)
  assert.equal(row?.transcriptRaw, 'hello from voice')
  assert.deepEqual(row?.files, [], 'the audio is gone, so the row does not name it')
})

test('without an intake a photo still reaches the session', async () => {
  const h = harness({})
  await h.router.start()
  const PROJ = `${process.env.HOME ?? '/home'}/proj-plain`
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  registerSession(h, PROJ)
  await flush()
  realDownloads(h, 'bytes')
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(10) }), kind: 'photo', fileRef: 'p10' })
  assert.equal(h.agent.sent.length, 1)
})
