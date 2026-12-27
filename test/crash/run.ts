// Runs one crash scenario: start a child, feed the script, let it die at the named point, start it again on the same
// folder, wait until it has settled, and return what the world and the file show. Every child started here is ended
// before this returns, also when a run fails or times out.
import '../helpers/isolate.ts'
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ISOLATED_ROOT } from '../helpers/isolate.ts'
import type { CrashPointName } from '../../src/router/crashpoint.ts'
import { World, type AgentRecord, type AgentState, type ChatMode, type ChildReq, type SentRecord } from './world.ts'

export type CrashAt = `${CrashPointName}` | `${CrashPointName}:${number}`

export type WorldStep =
  | { t: 'update'; key: string; text: string }
  | { t: 'chat'; mode: ChatMode }
  | { t: 'agent'; state: AgentState }

// The counts the checks may allow (repeats are only legal at a few points). The checks that use them come later.
export type Allowed = { repeatsToAgent: number; repeatsToChat: number; commandRuns: number }

export type Scenario = { name: string; script: WorldStep[]; crashAt?: CrashAt; expect: Partial<Allowed> }

export type IntakeRow = { key: string; text: string }

export type Report = {
  name: string
  signal: NodeJS.Signals | null // the exit signal of the first child, when it was killed
  given: string[] // the keys the child was handed, in order
  confirmedUpTo: number
  sent: SentRecord[]
  agentGot: AgentRecord[]
  rows: IntakeRow[] // read after the last child ended
  ms: number
}

export type ChildRun = { settled: boolean; code: number | null; signal: NodeJS.Signals | null; stderr: string }

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'child.ts')
const TIMEOUT_MS = 8_000
// Children this harness started and has not seen exit.
const live = new Set<ChildProcess>()

// Starts one child on the folder and serves the world to it until it settles or exits. The environment is built here,
// from nothing else: no chat token, and the kill point only when asked for.
export function launchChild(stateDir: string, world: World, crashAt?: string): Promise<ChildRun> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    STOLIK_CRASH_TEST: '1',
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
    child.on('message', (m: ChildMsgIn) => {
      if (m.t === 'hello') {
        child.send({ t: 'updates', items: world.pending() })
      } else if (m.t === 'settled') {
        settled = true
        child.disconnect()
      } else {
        const body = world.handle(m.body)
        if (body) child.send({ t: 'reply', rid: m.rid, body })
      }
    })
  })
}

type ChildMsgIn = { t: 'hello' } | { t: 'settled' } | { t: 'req'; rid: number; body: ChildReq }

function applyStep(world: World, step: WorldStep): void {
  if (step.t === 'update') world.add(step.key, step.text)
  else if (step.t === 'chat') world.chatMode = step.mode
  else world.agentState = step.state
}

function readRows(stateDir: string): IntakeRow[] {
  const file = join(stateDir, 'intake.db')
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare('SELECT key, text FROM intake ORDER BY id').all()
      .map(r => ({ key: String(r.key), text: String(r.text) }))
  } finally {
    db.close()
  }
}

function describe(run: ChildRun): string {
  return `${run.signal ?? `exit ${run.code}`}${run.settled ? ' after settling' : ''}${run.stderr ? ` (${run.stderr.trim()})` : ''}`
}

export async function runScenario(s: Scenario): Promise<Report> {
  const started = Date.now()
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'crash-'))
  const world = new World()
  try {
    for (const step of s.script) applyStep(world, step)
    const first = await launchChild(stateDir, world, s.crashAt)
    if (s.crashAt) {
      if (first.signal !== 'SIGKILL' || first.settled) {
        throw new Error(`${s.name}: expected SIGKILL at ${s.crashAt}, got ${describe(first)}`)
      }
      const second = await launchChild(stateDir, world)
      if (!second.settled || second.signal !== null || second.code !== 0) {
        throw new Error(`${s.name}: the restarted child did not settle, got ${describe(second)}`)
      }
    } else if (!first.settled || first.code !== 0) {
      throw new Error(`${s.name}: the child did not settle, got ${describe(first)}`)
    }
    return {
      name: s.name,
      signal: first.signal,
      given: [...world.given],
      confirmedUpTo: world.confirmedUpTo,
      sent: [...world.sent],
      agentGot: [...world.agentGot],
      rows: readRows(stateDir),
      ms: Date.now() - started,
    }
  } finally {
    for (const c of live) c.kill('SIGKILL')
    live.clear()
    rmSync(stateDir, { recursive: true, force: true })
  }
}
