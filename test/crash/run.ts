// Runs one crash scenario: start a child, feed it the updates, let it die at the named point, start it again on the same
// folder, wait until it has settled, and return what the journal and the message store show. Every child started here
// is ended before this returns, also when a run fails or times out.
import '../helpers/isolate.ts'
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ISOLATED_ROOT } from '../helpers/isolate.ts'
import { MESSAGES_FILE } from '../../src/adapters/messages-sqlite.ts'
import type { CrashPointName } from '../../src/router/crashpoint.ts'
import { pendingUpdates, readJournal, type ChildMsg, type FakeUpdate, type Folded, type ParentMsg } from './world.ts'

export type CrashAt = `${CrashPointName}` | `${CrashPointName}:${number}`

// One scenario: the owner's texts in order (message ids 1, 2, ...), and the point where the first child is killed.
export type Scenario = { name: string; texts: string[]; crashAt?: CrashAt }

export type RowOut = { id: number; message_id: string; state: string; reason: string | null; step: string | null }

export type Report = {
  name: string
  signal: NodeJS.Signals | null // the exit signal of the first child, when it was killed
  given: number[] // the update ids the chat gave the child, in order, over all starts
  confirmedUpTo: number
  sent: string[]
  handovers: string[]
  killed: string[]
  rows: RowOut[] // read after the last child ended
  ms: number
}

export type ChildRun = { settled: boolean; code: number | null; signal: NodeJS.Signals | null; stderr: string }

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'child.ts')
const TIMEOUT_MS = 15_000
// The second start of a child comes this long after the last thing the journal shows the first start did.
const RESTART_GAP_MS = 60_000
// Children this harness started and has not seen exit.
const live = new Set<ChildProcess>()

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
export function launchChild(stateDir: string, updates: FakeUpdate[], crashAt?: string): Promise<ChildRun> {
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
          startAt: folded.lastAt === null ? null : folded.lastAt + RESTART_GAP_MS,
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

function describe(run: ChildRun): string {
  return `${run.signal ?? `exit ${run.code}`}${run.settled ? ' after settling' : ''}${run.stderr ? ` (${run.stderr.trim()})` : ''}`
}

// Makes the folder a child starts on: the state folder and its XDG folders, all private.
export function makeStateDir(): string {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'crash-'))
  for (const dir of Object.values(xdgEnv(stateDir))) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return stateDir
}

export async function runScenario(s: Scenario): Promise<Report> {
  const started = Date.now()
  const stateDir = makeStateDir()
  const updates: FakeUpdate[] = s.texts.map((text, i) => ({ id: i + 1, text }))
  try {
    const first = await launchChild(stateDir, updates, s.crashAt)
    if (s.crashAt) {
      if (first.signal !== 'SIGKILL' || first.settled) {
        throw new Error(`${s.name}: expected SIGKILL at ${s.crashAt}, got ${describe(first)}`)
      }
      const second = await launchChild(stateDir, updates)
      if (!second.settled || second.signal !== null || second.code !== 0) {
        throw new Error(`${s.name}: the restarted child did not settle, got ${describe(second)}`)
      }
    } else if (!first.settled || first.code !== 0) {
      throw new Error(`${s.name}: the child did not settle, got ${describe(first)}`)
    }
    const folded: Folded = readJournal(stateDir)
    return {
      name: s.name,
      signal: first.signal,
      given: folded.given,
      confirmedUpTo: folded.confirmedUpTo,
      sent: folded.sent,
      handovers: folded.handovers,
      killed: folded.killed,
      rows: readRows(stateDir),
      ms: Date.now() - started,
    }
  } finally {
    for (const c of live) c.kill('SIGKILL')
    live.clear()
    rmSync(stateDir, { recursive: true, force: true })
  }
}
