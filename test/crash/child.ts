// The child of the crash harness, started with child_process.fork by test/crash/run.ts. It refuses to start unless the
// harness armed it and its folders are inside the temp folder the parent passed. It has no chat token in its
// environment. The chat, the agent and the clock are fakes from test/helpers/fakes.ts; the message store is the real one.
// Every send, hand-over, confirm and kill is written to the journal before it goes on, so the parent can read what the
// child did even when the child is killed.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { SqliteStore } from '../../src/adapters/store-sqlite.ts'
import { tgMsg } from '../../src/adapters/chat/tg-ids.ts'
import { makeIntake, openIntake, type Intake } from '../../src/router/intake.ts'
import { FakeConn, flush, harness, textFrom } from '../helpers/fakes.ts'
import { JOURNAL_FILE, type ChildMsg, type FakeUpdate, type JournalRec, type ParentMsg } from './world.ts'

const STATE = process.env.STOLIK_CRASH_STATE ?? ''
const ROOT = process.env.STOLIK_CRASH_ROOT ?? ''
const XDG_NAMES = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']
// The session the scenarios use: a folder the fake platform knows and the fake agent trusts.
const PROJ = `${process.env.HOME ?? '/home'}/proj-replay`
// The time the fake session takes to register before the first update.
const REGISTER_MS = 2_000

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

// One start of the child: the router runs on the store in the state folder, the updates are fed in order, each one
// confirmed right after the chat has taken it in, and the fake clock runs for three minutes so that the work settles.
async function run(items: FakeUpdate[], startAt: number | null): Promise<void> {
  let now = (): number => 0
  const messages = openIntake('on', dirs.state)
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
  }, 'on')
  // The chat confirms an update once intake has taken it in, before any handling. So the confirm goes to the journal
  // when the intake returns, and a kill inside the handling finds it already there.
  const idOf = new Map(items.map(u => [String(tgMsg(u.id)), u.id]))
  const intake: Intake = {
    ...takeIn,
    intake: item => {
      const v = takeIn.intake(item)
      const id = item.kind === 'press' ? undefined : idOf.get(String(item.inbound.messageId))
      if (id !== undefined) journal({ t: 'confirm', upTo: id, at: now() })
      return v
    },
  }
  const store = new SqliteStore({ stateDir: dirs.state, inboxDir: dirs.inbox, notesDir: dirs.notes })
  const h = harness({ intake, store })
  now = () => h.clock.now()
  if (startAt !== null && startAt > h.clock.now()) h.clock.advance(startAt - h.clock.now())

  // The outside world is recorded before the router can reach it. The real calls still run, so the fakes keep their state.
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = (text, opts) => {
    journal({ t: 'send', text, at: now() })
    return sendText(text, opts)
  }
  const sendToSession = h.agent.sendToSession.bind(h.agent)
  h.agent.sendToSession = (key, content, meta) => {
    const ok = sendToSession(key, content, meta)
    if (ok) journal({ t: 'handover', content, at: now() })
    return ok
  }
  const killSession = h.agent.killSession.bind(h.agent)
  h.agent.killSession = name => {
    journal({ t: 'killed', name, at: now() })
    return killSession(name)
  }

  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  await h.router.start()
  await flush()
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  await pass(h, REGISTER_MS)

  // The updates go one at a time. Each one is journaled as given, then handed to the chat, and the handling is waited
  // for before the next one.
  const chain = (async () => {
    for (const u of items) {
      journal({ t: 'given', id: u.id, at: now() })
      await h.chat.inbound(textFrom(u.text, { messageId: tgMsg(u.id) }))
    }
  })()
  chain.catch(e => {
    process.stderr.write(`update feed failed: ${String(e)}\n`)
    process.exit(4)
  })
  await pass(h, 180_000)
}

process.on('message', (m: ParentMsg) => {
  if (m.t !== 'updates') return
  run(m.items, m.startAt).then(() => send({ t: 'settled' }), (e: unknown) => {
    process.stderr.write(`run failed: ${String(e)}\n`)
    process.exit(5)
  })
})
// The parent ends a run by closing the channel.
process.on('disconnect', () => process.exit(0))

send({ t: 'hello' })
