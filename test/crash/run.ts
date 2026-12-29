// Runs one crash scenario: start a child, feed it the updates, let it die at the named point, start it again on the same
// folder, wait until it has settled, and return what the journal and the message store show. Every child started here
// is ended before this returns, also when a run fails or times out.
import '../helpers/isolate.ts'
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ISOLATED_ROOT } from '../helpers/isolate.ts'
import { MESSAGES_FILE } from '../../src/adapters/messages-sqlite.ts'
import type { CrashPointName } from '../../src/router/crashpoint.ts'
import { pendingUpdates, readJournal, type ChildMsg, type FakeUpdate, type Folded, type ParentMsg } from './world.ts'

export type CrashAt = `${CrashPointName}` | `${CrashPointName}:${number}`

// One update of a scenario: the owner's text, or a voice note (its words are the fake transcription's).
export type Upd = string | { voice: true } | { tap: string }

// One scenario: the updates in order (message ids 1, 2, ...), and the point where the first child is killed.
// `downFor`: the ms the child is down before its second start (default RESTART_GAP_MS). `refuseSends`: the chat refuses
// every send of the second start. `startup: false`: no session of the folder is registered at the first start, so a text
// such as "new proj-replay: ..." starts one. `register`: in which child a started session registers (default 'first').
// `thirdStart`: a third normal start after the second. `mayNotReach`: the kill point may not be passed; then it is a
// normal run. `burst`: the updates are handed in at once, not one after the other, as the chat takes them in.
export type Scenario = {
  name: string
  updates: Upd[]
  crashAt?: CrashAt
  downFor?: number
  refuseSends?: boolean
  startup?: boolean
  // 'restart': a session that the second start itself starts registers in it.
  register?: 'first' | 'second' | 'never' | 'restart'
  thirdStart?: boolean
  mayNotReach?: boolean
  burst?: boolean
  // The mode of the message store in every start ('on' when left out).
  inbox?: 'on' | 'keep'
  // The outbox scenarios: the router's outbox mode, the text the folder's session answers with in the first start, and
  // whether it gives the same answer again in the second start (the model's retry of a reply it got no result for).
  outbox?: 'durable'
  answer?: string
  answerAgain?: boolean
  // The button scenarios (config buttons "durable" in every start). `second`: a second session, of another folder, so a
  // plain text asks which session. `permission`: the folder's session asks for a permission with this request id in the
  // first start. `tapsAfter`: the taps of the second start.
  buttons?: 'durable'
  second?: boolean
  permission?: string
  tapsAfter?: string[]
  // `startupAfter: false`: the folder's session does not register in the second start.
  startupAfter?: boolean
}

// What one start of a child does: whether the folder's session registers at the start, whether the chat refuses sends,
// whether a started session registers in this start, and the ms the child was down before it (from the last journal time).
export type StartPlan = { startup: boolean; refuseSends: boolean; register: 'now' | 'later' | 'never'; gapMs: number; burst: boolean; inbox?: 'on' | 'keep'; outbox?: 'durable'; answer?: string; buttons?: 'durable'; second?: boolean; permission?: string; taps?: string[] }

// One part of an outbox row, as the file has it after the last child ended.
export type PartOut = { outbox: number; seq: number; state: string; rowState: string; body: string; mark: string | null; mayRepeat: boolean }

export type RowOut = { id: number; message_id: string; state: string; reason: string | null; step: string | null }

export type Report = {
  name: string
  signal: NodeJS.Signals | null // the exit signal of the first child, when it was killed
  given: number[] // the update ids the chat gave the child, in order, over all starts
  confirmedUpTo: number
  sent: string[]
  handovers: string[]
  handMsgs: string[] // the chat message id of each hand-over, as the router gave it to the session (wire form)
  started: string[] // the spawn token of each session start, in order
  transcribes: number
  killed: string[]
  verdicts: string[] // the permission verdicts a session got, as "<behavior> <request id>"
  partFiles: string[] // the .part files left in the inbox folder: a download that was cut off
  crashed: boolean // the first start was killed
  rows: RowOut[] // read after the last child ended
  parts: PartOut[] // the outbox parts, read after the last child ended
  ms: number
}

export type ChildRun = { settled: boolean; code: number | null; signal: NodeJS.Signals | null; stderr: string }


const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'child.ts')
const TIMEOUT_MS = 15_000
// The second start of a child comes this long after the last thing the journal shows the first start did.
export const RESTART_GAP_MS = 60_000

// The start plan of a start that is not the first: no crash, a normal run.
const NORMAL: StartPlan = { startup: true, refuseSends: false, register: 'never', gapMs: RESTART_GAP_MS, burst: false }

// The XDG folders of a child, inside its state folder. They are made by the caller before the child starts.
function xdgEnv(stateDir: string): NodeJS.ProcessEnv {
  return {
    XDG_STATE_HOME: join(stateDir, 'xdg', 'state'),
    XDG_CONFIG_HOME: join(stateDir, 'xdg', 'config'),
    XDG_CACHE_HOME: join(stateDir, 'xdg', 'cache'),
    XDG_RUNTIME_DIR: join(stateDir, 'xdg', 'runtime'),
  }
}

// Starts one child on the folder and feeds it the updates it has not confirmed yet, until it settles or exits. The
// environment is built here, from nothing else: no chat token, and the kill point only when asked for.
// `live`: the children of the caller that have not exited yet; the caller ends them.
export function launchChild(stateDir: string, updates: FakeUpdate[], crashAt?: string, plan: StartPlan = NORMAL, live = new Set<ChildProcess>()): Promise<ChildRun> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    ...xdgEnv(stateDir),
    STOLIK_CRASH_TEST: '1',
    STOLIK_CRASH_CHILD: '1',
    STOLIK_CRASH_ROOT: ISOLATED_ROOT,
    STOLIK_CRASH_STATE: stateDir,
  }
  if (crashAt) env.STOLIK_CRASH_AT = crashAt
  const child = fork(CHILD, [], {
    env,
    execArgv: ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'],
    silent: true,
  })
  live.add(child)
  return new Promise((resolve, reject) => {
    let stderr = ''
    let settled = false
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child timed out after ${TIMEOUT_MS} ms: ${stderr}`))
    }, TIMEOUT_MS)
    // The run ends when the child has exited and its stderr has been read to the end. 'exit' can come first.
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
    let stderrEnded = !child.stderr
    const finish = (): void => {
      if (!exit || !stderrEnded) return
      clearTimeout(timer)
      live.delete(child)
      resolve({ settled, code: exit.code, signal: exit.signal, stderr })
    }
    child.stderr?.on('end', () => { stderrEnded = true; finish() })
    child.on('exit', (code, signal) => { exit = { code, signal }; finish() })
    child.on('error', err => { clearTimeout(timer); reject(err) })
    child.on('message', (m: ChildMsg) => {
      if (m.t === 'hello') {
        // The journal of the earlier starts decides what is still unconfirmed, and when this start is.
        const folded = readJournal(stateDir)
        const msg: ParentMsg = {
          t: 'updates',
          items: pendingUpdates(updates, folded.confirmedUpTo),
          startAt: folded.lastAt === null ? null : folded.lastAt + plan.gapMs,
          startup: plan.startup,
          refuseSends: plan.refuseSends,
          registerNow: plan.register === 'now',
          // A session started by an earlier start registers now, with its token, when this start is the one it waits for.
          registerToken: plan.register === 'later' && folded.started.length > 0 ? folded.started[folded.started.length - 1] : null,
          burst: plan.burst,
          ...(plan.inbox ? { inbox: plan.inbox } : {}),
          ...(plan.outbox ? { outbox: plan.outbox } : {}),
          ...(plan.answer !== undefined ? { answer: plan.answer } : {}),
          ...(plan.buttons ? { buttons: plan.buttons } : {}),
          ...(plan.second ? { second: true } : {}),
          ...(plan.permission !== undefined ? { permission: plan.permission } : {}),
          ...(plan.taps ? { taps: plan.taps } : {}),
        }
        child.send(msg)
      } else if (m.t === 'settled') {
        settled = true
        child.disconnect()
      }
    })
  })
}

function readRows(stateDir: string): RowOut[] {
  const file = join(stateDir, 'state', MESSAGES_FILE)
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare('SELECT id, message_id, state, reason, step FROM inbox ORDER BY id').all()
      .map(r => ({
        id: Number(r.id),
        message_id: String(r.message_id),
        state: String(r.state),
        reason: r.reason === null ? null : String(r.reason),
        step: r.step === null ? null : String(r.step),
      }))
  } finally {
    db.close()
  }
}

function readParts(stateDir: string): PartOut[] {
  const file = join(stateDir, 'state', MESSAGES_FILE)
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare(`SELECT p.outbox_id, p.seq, p.state, o.state AS row_state, p.body, p.mark, p.may_repeat
        FROM outbox_parts p JOIN outbox o ON o.id = p.outbox_id ORDER BY p.outbox_id, p.seq`).all()
      .map(r => ({
        outbox: Number(r.outbox_id), seq: Number(r.seq), state: String(r.state), rowState: String(r.row_state),
        body: String(r.body ?? ''), mark: r.mark === null ? null : String(r.mark), mayRepeat: Number(r.may_repeat) === 1,
      }))
  } finally {
    db.close()
  }
}

function describe(run: ChildRun): string {
  return `${run.signal ?? `exit ${run.code}`}${run.settled ? ' after settling' : ''}${run.stderr ? ` (${run.stderr.trim()})` : ''}`
}

// Makes the folder a child starts on: the state folder and its XDG folders, all private.
export function makeStateDir(): string {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'crash-'))
  for (const dir of Object.values(xdgEnv(stateDir))) if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return stateDir
}

// The .part files a download left in the inbox folder, by name.
function partFiles(stateDir: string): string[] {
  const dir = join(stateDir, 'inbox')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true }).map(String).filter(name => name.endsWith('.part'))
}

export async function runScenario(s: Scenario): Promise<Report> {
  const started = Date.now()
  const stateDir = makeStateDir()
  const updates: FakeUpdate[] = s.updates.map((u, i) => (typeof u === 'string' ? { id: i + 1, text: u } : 'tap' in u ? { id: i + 1, text: '', tap: u.tap } : { id: i + 1, text: '', voice: true }))
  const buttons = { ...(s.buttons ? { buttons: s.buttons } : {}), ...(s.second ? { second: true } : {}) }
  const register = s.register ?? 'first'
  const burst = s.burst === true
  const outbox = s.outbox ? { outbox: s.outbox } : {}
  const first: StartPlan = { startup: s.startup ?? true, refuseSends: false, register: register === 'first' ? 'now' : 'never', gapMs: RESTART_GAP_MS, burst, inbox: s.inbox, ...outbox, ...buttons, ...(s.permission !== undefined ? { permission: s.permission } : {}), ...(s.answer !== undefined ? { answer: s.answer } : {}) }
  const second: StartPlan = { startup: s.startupAfter ?? s.startup ?? true, refuseSends: s.refuseSends === true, register: register === 'second' ? 'later' : register === 'restart' ? 'now' : 'never', gapMs: s.downFor ?? RESTART_GAP_MS, burst, inbox: s.inbox, ...outbox, ...buttons, ...(s.tapsAfter ? { taps: s.tapsAfter } : {}), ...(s.answerAgain && s.answer !== undefined ? { answer: s.answer } : {}) }
  // The children of this scenario: only these are ended at its end, so scenarios run at once do not kill each other.
  const live = new Set<ChildProcess>()
  try {
    const one = await launchChild(stateDir, updates, s.crashAt, first, live)
    const crashed = one.signal === 'SIGKILL'
    if (s.crashAt && !crashed && !s.mayNotReach) {
      throw new Error(`${s.name}: expected SIGKILL at ${s.crashAt}, got ${describe(one)}`)
    }
    if (crashed && one.settled) throw new Error(`${s.name}: killed, but reported settled: ${describe(one)}`)
    if (!crashed && (!one.settled || one.code !== 0)) {
      throw new Error(`${s.name}: the child did not settle, got ${describe(one)}`)
    }
    if (crashed) {
      const two = await launchChild(stateDir, updates, undefined, second, live)
      if (!two.settled || two.signal !== null || two.code !== 0) {
        throw new Error(`${s.name}: the restarted child did not settle, got ${describe(two)}`)
      }
      if (s.thirdStart) {
        const three = await launchChild(stateDir, updates, undefined, { ...NORMAL, startup: second.startup, gapMs: RESTART_GAP_MS, burst, inbox: s.inbox }, live)
        if (!three.settled || three.signal !== null || three.code !== 0) {
          throw new Error(`${s.name}: the third child did not settle, got ${describe(three)}`)
        }
      }
    }
    const folded: Folded = readJournal(stateDir)
    return {
      name: s.name,
      signal: one.signal,
      given: folded.given,
      confirmedUpTo: folded.confirmedUpTo,
      sent: folded.sent,
      handovers: folded.handovers,
      handMsgs: folded.handMsgs,
      started: folded.started,
      transcribes: folded.transcribes,
      killed: folded.killed,
      verdicts: folded.verdicts,
      partFiles: partFiles(stateDir),
      crashed,
      rows: readRows(stateDir),
      parts: readParts(stateDir),
      ms: Date.now() - started,
    }
  } finally {
    for (const c of live) c.kill('SIGKILL')
    live.clear()
    rmSync(stateDir, { recursive: true, force: true })
  }
}
