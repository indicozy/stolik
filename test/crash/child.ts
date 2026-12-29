// The child of the crash harness, started with child_process.fork by test/crash/run.ts. It refuses to start unless the
// harness armed it and its folders are inside the temp folder the parent passed. It has no chat token in its
// environment. The chat, the agent and the clock are fakes from test/helpers/fakes.ts; the message store is the real one.
// Every send, hand-over, confirm and kill is written to the journal before it goes on, so the parent can read what the
// child did even when the child is killed.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { SqliteStore } from '../../src/adapters/store-sqlite.ts'
import { tgMsg } from '../../src/adapters/chat/tg-ids.ts'
import { KeyedSerial } from '../../src/adapters/chat/telegram.ts'
import { makeIntake, openIntake, type Intake } from '../../src/router/intake.ts'
import { resumeAtStart } from '../../src/router/outbox.ts'
import { FakeConn, flush, harness, textFrom, writeDownload } from '../helpers/fakes.ts'
import { JOURNAL_FILE, type ChildMsg, type FakeUpdate, type JournalRec, type ParentMsg } from './world.ts'

const STATE = process.env.STOLIK_CRASH_STATE ?? ''
const ROOT = process.env.STOLIK_CRASH_ROOT ?? ''
const XDG_NAMES = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']
// The session the scenarios use: a folder the fake platform knows and the fake agent trusts.
const PROJ = `${process.env.HOME ?? '/home'}/proj-replay`
// The time the fake session takes to register before the first update.
const REGISTER_MS = 2_000
// The time between a session's start and its register, when the start registers in this child.
const REGISTER_AFTER_START_MS = 1_000
// The second folder of the button scenarios, and the pid of its session.
const PROJ2 = `${process.env.HOME ?? '/home'}/proj-other`

// Whether a path is the temp folder itself, or a path outside it.
function outside(path: string): boolean {
  const rel = relative(resolve(ROOT), resolve(path))
  return rel === '' || rel.startsWith('..') || isAbsolute(rel)
}

// Refuse before anything is opened. The state folder and the XDG folders must each exist and be inside the temp folder.
function refusal(): string | null {
  if (process.env.STOLIK_CRASH_TEST !== '1') return 'STOLIK_CRASH_TEST is not 1'
  if (!ROOT || !STATE) return 'no state folder or temp folder was passed'
  if (outside(STATE)) return `state folder ${STATE} is outside the temp folder`
  for (const name of XDG_NAMES) {
    const dir = process.env[name] ?? ''
    if (!dir) return `${name} is not set`
    if (!existsSync(dir)) return `${name} folder does not exist`
    if (outside(dir)) return `${name} folder ${dir} is outside the temp folder`
  }
  return null
}

const why = refusal()
if (why) {
  process.stderr.write(`crash child refused: ${why}\n`)
  process.exit(2)
}

const stateDir = resolve(STATE)
mkdirSync(stateDir, { recursive: true, mode: 0o700 })
const dirs = {
  state: join(stateDir, 'state'),
  inbox: join(stateDir, 'inbox'),
  notes: join(stateDir, 'notes'),
}
const journalFile = join(stateDir, JOURNAL_FILE)

function journal(rec: JournalRec): void {
  appendFileSync(journalFile, JSON.stringify(rec) + '\n')
}

function send(msg: ChildMsg): void {
  if (!process.send) throw new Error('no IPC channel')
  process.send(msg)
}

// Lets the fake clock run for ms, in steps, with the router's work done between the steps.
async function pass(h: { clock: { advance(ms: number): void } }, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}

// A session of the scenario's folder registers with the spawn token it was started with (none for the folder's own).
function register(h: { agent: { receive(conn: FakeConn, msg: object): void } }, spawnToken: string | null, pid: number, cwd = PROJ): FakeConn {
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd, ...(spawnToken === null ? {} : { spawnToken }) })
  return conn
}

// One start of the child: the router runs on the store in the state folder, the updates are fed in order, each one
// confirmed right after the chat has taken it in, and the fake clock runs for three minutes so that the work settles.
async function run(m: ParentMsg): Promise<void> {
  const items = m.items
  let now = (): number => 0
  const mode = m.inbox ?? 'on'
  const messages = openIntake(mode, dirs.state)
  if (!messages) throw new Error('the intake store is off')
  const takeIn = makeIntake(messages, {
    now: () => now(),
    log: () => {},
    notice: () => {},
    alert: text => {
      process.stderr.write(`alert: ${text}\n`)
      process.exit(3)
    },
    fatal: reason => {
      process.stderr.write(`fatal: ${reason}\n`)
      process.exit(3)
    },
  }, mode)
  // The chat confirms an update once intake has taken it in, before any handling. So the confirm goes to the journal
  // when the intake returns, and a kill inside the handling finds it already there.
  const idOf = new Map(items.map(u => [String(tgMsg(u.id)), u.id]))
  const tapOf = new Map(items.filter(u => u.tap !== undefined).map(u => [`u${u.id}`, u.id]))
  const intake: Intake = {
    ...takeIn,
    intake: item => {
      const v = takeIn.intake(item)
      const id = item.kind === 'press' ? tapOf.get(item.press.pressId) : idOf.get(String(item.inbound.messageId))
      if (id !== undefined) journal({ t: 'confirm', upTo: id, at: now() })
      return v
    },
  }
  const store = new SqliteStore({ stateDir: dirs.state, inboxDir: dirs.inbox, notesDir: dirs.notes })
  // The fake transcription: it is journaled, and it gives the same words for every voice note.
  const ml = {
    transcribe: async (): Promise<string> => {
      journal({ t: 'transcribe', at: now() })
      return 'spoken words'
    },
    close: (): void => {},
  }
  const h = harness({ intake, store, ml, ...(m.outbox ? { outbox: m.outbox } : {}), ...(m.buttons ? { buttons: m.buttons } : {}) })
  now = () => h.clock.now()
  // The real chat hands every inbound message, new or requeued, to one queue per chat and topic (telegram.ts receive).
  // The fake chat would call the handler at once, so a new message could overtake a recovered one; the same queue here.
  const serial = new KeyedSerial()
  const onInbound = h.chat.onInbound.bind(h.chat)
  h.chat.onInbound = fn => onInbound(m => serial.run(`${m.chat.id}|${m.chat.thread ?? ''}`, () => fn(m)))
  if (m.startAt !== null && m.startAt > h.clock.now()) h.clock.advance(m.startAt - h.clock.now())

  // The outside world is recorded before the router can reach it. The real calls still run, so the fakes keep their state.
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = (text, opts) => {
    // A refused send is not journaled: the chat did not take it.
    if (m.refuseSends) return Promise.reject(new Error('the chat refused the send'))
    journal({ t: 'send', text, at: now() })
    return sendText(text, opts)
  }
  // A voice note's file is downloaded into the folder the router gives it: a small file, as writeDownload makes.
  const chat = h.chat as unknown as { download: (ref: string, dest: string) => Promise<void> }
  chat.download = (ref, dest) => writeDownload(ref, dest)
  const sendToSession = h.agent.sendToSession.bind(h.agent)
  h.agent.sendToSession = (key, content, meta) => {
    const ok = sendToSession(key, content, meta)
    if (ok) journal({ t: 'handover', content, mid: meta.message_id ?? '', at: now() })
    return ok
  }
  const startSession = h.agent.startSession.bind(h.agent)
  h.agent.startSession = async spec => {
    journal({ t: 'started', token: spec.spawnToken, at: now() })
    const name = await startSession(spec)
    if (m.registerNow) h.clock.setTimer(() => register(h, spec.spawnToken, 4343, spec.dir), REGISTER_AFTER_START_MS)
    return name
  }
  // A stop of a session's process (stopClaude in close.ts) is a SIGTERM to its pid; the SIGKILL after it is the same stop.
  const signal = h.platform.signal.bind(h.platform)
  h.platform.signal = (pid, sig) => {
    if (sig === 'SIGTERM') journal({ t: 'killed', name: `pid ${pid}`, at: now() })
    return signal(pid, sig)
  }
  const killSession = h.agent.killSession.bind(h.agent)
  h.agent.killSession = name => {
    journal({ t: 'killed', name, at: now() })
    return killSession(name)
  }

  const answerPermission = h.agent.answerPermission.bind(h.agent)
  h.agent.answerPermission = (key, requestId, behavior) => {
    const ok = answerPermission(key, requestId, behavior)
    if (ok) journal({ t: 'verdict', requestId, behavior, at: now() })
    return ok
  }
  // The newest button whose label or callback data matches the pattern, and the message that carries it. A permission
  // prompt has its keyboard made by the chat adapter: its buttons are those of the request.
  const findButton = (pattern: string): { data: string; message: string } | null => {
    const re = new RegExp(pattern)
    type B = { text: string; data?: string }
    const hit = (rows: readonly B[], message: unknown): { data: string; message: string } | null => {
      const b = rows.find(x => x.data !== undefined && (re.test(x.text) || re.test(x.data)))
      return b?.data !== undefined ? { data: b.data, message: String(message) } : null
    }
    for (const e of [...h.chat.rowEdits].reverse()) {
      const found = hit(e.rows.flat(), e.messageId)
      if (found) return found
    }
    for (const s of [...h.chat.sent].reverse()) {
      const perm = s.opts?.perm
      const rows: B[] = perm ? [{ text: 'Allow', data: `perm:allow:${perm.requestId}` }, { text: 'Deny', data: `perm:deny:${perm.requestId}` }] : (s.opts?.rows ?? []).flat()
      const found = hit(rows, s.id)
      if (found) return found
    }
    return null
  }
  const tap = async (pattern: string, pressId: string): Promise<void> => {
    const b = findButton(pattern)
    if (!b) throw new Error(`no button matches ${pattern}: ${JSON.stringify(h.chat.texts().slice(-4))}`)
    await h.chat.callback({ pressId, data: b.data, message: b.message as never, from: h.router.ownerId })
    await flush()
  }

  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  if (m.second) {
    h.platform.dirs.add(PROJ2)
    h.agent.trusted.add(PROJ2)
  }
  await h.router.start()
  await flush()
  // The fake chat does not say that it is connected; the real one does, and the outbox goes on then (core.ts onStarted).
  if (m.outbox) await resumeAtStart(h.router)
  const folder = m.startup ? register(h, null, 4242) : null
  if (m.second) register(h, null, 4243, PROJ2)
  await flush()
  if (m.permission !== undefined && folder) {
    h.platform.away = true
    h.agent.receive(folder, { t: 'permission_request', request_id: m.permission, tool_name: 'Bash', description: 'list the folder', input_preview: 'ls' })
    await flush()
  }
  await pass(h, REGISTER_MS)
  if (m.registerToken !== null) register(h, m.registerToken, 4343)

  // The updates go one at a time. Each one is journaled as given, then handed to the chat, and the handling is waited
  // for before the next one.
  // A burst: every update is handed in at once, as the chat does (intake at once, handling in the queue).
  const chain = (async () => {
    const handled: Promise<void>[] = []
    for (const u of items) {
      journal({ t: 'given', id: u.id, at: now() })
      if (u.tap !== undefined) {
        await tap(u.tap, `u${u.id}`)
        continue
      }
      const inbound = u.voice
        ? textFrom('', { messageId: tgMsg(u.id), kind: 'voice', fileRef: 'f1' })
        : textFrom(u.text, { messageId: tgMsg(u.id) })
      if (m.burst) handled.push(h.chat.inbound(inbound))
      else await h.chat.inbound(inbound)
    }
    await Promise.all(handled)
    // The taps of this start come once the start has said what it has to say (a tap that was cut off, a message left over).
    if (m.taps && m.taps.length > 0) {
      await pass(h, 5_000)
      for (const [i, t] of m.taps.entries()) {
        await tap(t, `late${now()}-${i}`)
        await pass(h, 1_000)
      }
    }
    // The session's answer: a reply through its channel, as the reply tool sends it.
    if (m.answer !== undefined && folder) h.agent.receive(folder, { t: 'reply', reqId: 'answer', text: m.answer, kind: 'response' })
  })()
  chain.catch(e => {
    process.stderr.write(`update feed failed: ${String(e)}\n`)
    process.exit(4)
  })
  await pass(h, 180_000)
}

process.on('message', (m: ParentMsg) => {
  if (m.t !== 'updates') return
  run(m).then(() => send({ t: 'settled' }), (e: unknown) => {
    process.stderr.write(`run failed: ${String(e)}\n`)
    process.exit(5)
  })
})
// The parent ends a run by closing the channel.
process.on('disconnect', () => process.exit(0))

send({ t: 'hello' })
