// Backend registry for the router (stage 4a): health checks, session counts, starts and stops for the local model servers
// that profiles point at (`ResolvedBackend`, src/brain/profiles.ts). Everything that touches the OS comes in through
// `BackendDeps`, so the tests run it with a fake clock, a fake spawn and a real local HTTP server.
import { spawn as cpSpawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ResolvedBackend } from '../brain/profiles.ts'

export type SpawnHandle = { pid: number; onExit: (cb: (code: number | null, signal: string | null) => void) => void }
export type AcquireResult = { ok: true } | { ok: false; reason: string }
// graceEndsAt: when the stop of an idle stolik-started backend is due (ms, the deps clock); null when no grace runs.
export type BackendStatus = { up?: boolean; sessions: number; startedByStolik: boolean; stopping: boolean; graceEndsAt: number | null }

export type BackendDeps = {
  backends: Map<string, ResolvedBackend>
  stateDir: string
  resourceMode: () => Promise<'desk' | 'away'>
  fetch: typeof fetch
  // Starts argv detached in its own process group, output appended to opts.logPath. Throws when no pid came back.
  spawn: (argv: string[], opts: { logPath: string }) => SpawnHandle
  // Signal 0 only checks that the pid exists. Throws when it does not (the real process.kill does too).
  kill: (pid: number, sig: 0 | NodeJS.Signals) => void
  now: () => number
  setTimer: (cb: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  log: (line: string) => void
}

const HEALTH_TIMEOUT_MS = 2000
const POLL_MS = 2000
const STOP_WAIT_MS = 15000
const STOP_STEP_MS = 1000
const TAIL_LINES = 5

type Running = { pid: number; startedAt: number }
// One in-flight start, shared by every acquire that arrives while it runs. `keys` are the sessions it added.
type Start = { keys: Set<string>; done: Promise<AcquireResult> }

const fail = (reason: string): AcquireResult => ({ ok: false, reason })

export class Backends {
  private readonly deps: BackendDeps
  private readonly sessions = new Map<string, Set<string>>()
  private readonly running = new Map<string, Running>()
  private readonly starting = new Map<string, Start>()
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly grace = new Map<string, { handle: unknown; endsAt: number }>()
  private readonly lastUp = new Map<string, boolean>()

  constructor(deps: BackendDeps) {
    this.deps = deps
  }

  async acquire(name: string, key: string): Promise<AcquireResult> {
    const b = this.deps.backends.get(name)
    if (!b) return fail(`${name} is not a configured backend.`)
    const pendingStop = this.stopping.get(name)
    if (pendingStop) await pendingStop
    if (await this.probe(b)) return this.admit(b, key)
    const joined = this.join(b, key)
    if (joined) return joined
    // Re-checked after the await: another acquire may have started the backend meanwhile.
    if (b.desk === 'refuse' && (await this.currentMode()) === 'desk') {
      return fail(`${name} is off and the PC is in desk mode.`)
    }
    const joinedLate = this.join(b, key)
    if (joinedLate) return joinedLate
    if (this.isFull(b, key)) return fail(this.fullReason(b))
    if (!b.start) return fail(`${name} is not running and has no start command.`)
    let settle: (r: AcquireResult) => void = () => undefined
    const done = new Promise<AcquireResult>(res => {
      settle = res
    })
    const entry: Start = { keys: new Set([key]), done }
    this.addKey(name, key)
    this.starting.set(name, entry)
    void this.start(b, entry).then(settle)
    return done
  }

  release(name: string, key: string): void {
    if (!this.sessions.get(name)?.has(key)) return
    this.dropKey(name, key)
    this.maybeGrace(name)
  }

  // The status of a backend as the router last saw it. `up` is the last health answer (undefined before any check).
  status(name: string): BackendStatus {
    return {
      up: this.lastUp.get(name),
      sessions: this.sessionCount(name),
      startedByStolik: this.running.has(name),
      stopping: this.stopping.has(name),
      graceEndsAt: this.grace.get(name)?.endsAt ?? null,
    }
  }

  // A fresh health GET. Updates the `up` that status() reports.
  async health(name: string): Promise<boolean> {
    const b = this.deps.backends.get(name)
    return b ? this.probe(b) : false
  }

  // Backends that stolik started and that are still running (for the desk-flip warning).
  stolikStarted(): string[] {
    return [...this.running.keys()]
  }

  // `/backends stop <name>`: stops a backend now. Only a backend stolik started, with no sessions; the reason says why not.
  async stopNow(name: string): Promise<AcquireResult> {
    if (!this.deps.backends.has(name)) return fail(`${name} is not a configured backend.`)
    if (!this.running.has(name)) return fail(`stolik did not start ${name}; it stays.`)
    const n = this.sessionCount(name)
    if (n > 0) return fail(`${name} has ${n} sessions; close them first.`)
    this.cancelGrace(name)
    await this.stop(name)
    return { ok: true }
  }

  // Re-adopts the backends recorded in state.json whose pid is alive and whose health answers. Others are dropped.
  // A re-adopted backend with no sessions gets its grace timer, so nobody having to ask for it again still stops it.
  async restore(): Promise<void> {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.statePath(), 'utf8'))
    } catch {
      return
    }
    if (!raw || typeof raw !== 'object') return
    for (const [name, value] of Object.entries(raw)) {
      const b = this.deps.backends.get(name)
      const entry = value as { pid?: unknown; startedAt?: unknown }
      if (!b || typeof entry?.pid !== 'number' || typeof entry.startedAt !== 'number') {
        this.deps.log(`${name}: dropped a bad state entry`)
        continue
      }
      if (!this.isAlive(entry.pid) || !(await this.probe(b))) {
        this.deps.log(`${name}: pid ${entry.pid} is gone or not answering, dropped`)
        continue
      }
      this.running.set(name, { pid: entry.pid, startedAt: entry.startedAt })
      this.deps.log(`${name}: re-adopted pid ${entry.pid}`)
      this.maybeGrace(name)
    }
    this.save()
  }

  private admit(b: ResolvedBackend, key: string): AcquireResult {
    if (this.isFull(b, key)) return fail(this.fullReason(b))
    this.addKey(b.name, key)
    this.cancelGrace(b.name)
    return { ok: true }
  }

  // Joins a start already in flight, or null when none runs.
  private join(b: ResolvedBackend, key: string): Promise<AcquireResult> | null {
    const inflight = this.starting.get(b.name)
    if (!inflight) return null
    if (this.isFull(b, key)) return Promise.resolve(fail(this.fullReason(b)))
    this.addKey(b.name, key)
    inflight.keys.add(key)
    return inflight.done
  }

  private async start(b: ResolvedBackend, entry: Start): Promise<AcquireResult> {
    const name = b.name
    const argv = [...b.launchPrefix, ...(b.start ?? [])]
    const logPath = this.logPath(name)
    mkdirSync(dirname(logPath), { recursive: true })
    let handle: SpawnHandle
    try {
      handle = this.deps.spawn(argv, { logPath })
    } catch (err) {
      this.deps.log(`${name}: spawn failed: ${String(err)}`)
      return this.failStart(b, entry, `${name} failed to start: ${this.tail(logPath)}`)
    }
    const pid = handle.pid
    const exit = { state: null as { code: number | null; signal: string | null } | null }
    handle.onExit((code, signal) => {
      exit.state = { code, signal }
      if (this.running.get(name)?.pid === pid) {
        this.running.delete(name)
        this.save()
      }
    })
    const startedAt = this.deps.now()
    this.running.set(name, { pid, startedAt })
    this.save()
    this.deps.log(`${name}: started (pid ${pid})`)
    const deadline = startedAt + b.startTimeoutSec * 1000
    for (;;) {
      await this.sleep(POLL_MS)
      if (await this.probe(b)) return this.started(b)
      if (exit.state) return this.failStart(b, entry, `${name} failed to start: ${this.tail(logPath)}`)
      if (this.deps.now() >= deadline) {
        void this.terminateGroup(pid)
        return this.failStart(b, entry, `${name} did not answer within ${b.startTimeoutSec}s.`)
      }
    }
  }

  private started(b: ResolvedBackend): AcquireResult {
    this.starting.delete(b.name)
    this.deps.log(`${b.name}: answering`)
    if (this.sessionCount(b.name) === 0) this.maybeGrace(b.name)
    return { ok: true }
  }

  private failStart(b: ResolvedBackend, entry: Start, reason: string): AcquireResult {
    this.running.delete(b.name)
    this.save()
    for (const key of entry.keys) this.dropKey(b.name, key)
    this.starting.delete(b.name)
    this.deps.log(reason)
    return fail(reason)
  }

  // The grace timer is armed once the last session is gone and stolik started the process.
  private maybeGrace(name: string): void {
    if (this.sessionCount(name) > 0 || !this.running.has(name) || this.starting.has(name) || this.grace.has(name)) return
    const b = this.deps.backends.get(name)
    if (!b) return
    const endsAt = this.deps.now() + b.graceMinutes * 60_000
    const handle = this.deps.setTimer(() => {
      this.grace.delete(name)
      this.stop(name).catch(err => this.deps.log(`${name}: stop failed: ${String(err)}`))
    }, b.graceMinutes * 60_000)
    this.grace.set(name, { handle, endsAt })
  }

  private cancelGrace(name: string): void {
    const g = this.grace.get(name)
    if (!g) return
    this.deps.clearTimer(g.handle)
    this.grace.delete(name)
  }

  private stop(name: string): Promise<void> {
    const pending = this.stopping.get(name)
    if (pending) return pending
    const r = this.running.get(name)
    const b = this.deps.backends.get(name)
    if (!r || !b) return Promise.resolve()
    const p = this.doStop(b, r).finally(() => this.stopping.delete(name))
    this.stopping.set(name, p)
    return p
  }

  private async doStop(b: ResolvedBackend, r: Running): Promise<void> {
    const name = b.name
    this.deps.log(`${name}: no sessions, stopping`)
    if (b.stop) {
      const exited = new Promise<void>(resolve => {
        try {
          this.deps.spawn(b.stop ?? [], { logPath: this.logPath(name) }).onExit(() => resolve())
        } catch (err) {
          this.deps.log(`${name}: stop command failed: ${String(err)}`)
          resolve()
        }
      })
      await Promise.race([exited, this.sleep(STOP_WAIT_MS)])
    } else {
      await this.terminateGroup(r.pid)
    }
    if (this.running.get(name)?.pid === r.pid) {
      this.running.delete(name)
      this.save()
    }
  }

  // SIGTERM the process group, then SIGKILL it if it is still alive after STOP_WAIT_MS (polled in 1 s steps).
  private async terminateGroup(pid: number): Promise<void> {
    this.signal(-pid, 'SIGTERM')
    for (let waited = 0; waited < STOP_WAIT_MS && this.isAlive(pid); waited += STOP_STEP_MS) {
      await this.sleep(STOP_STEP_MS)
    }
    if (this.isAlive(pid)) this.signal(-pid, 'SIGKILL')
  }

  // An unreadable resource mode counts as desk: refusing a start is the safe side.
  private async currentMode(): Promise<'desk' | 'away'> {
    try {
      return await this.deps.resourceMode()
    } catch (err) {
      this.deps.log(`resource mode unknown, treating as desk: ${String(err)}`)
      return 'desk'
    }
  }

  private async probe(b: ResolvedBackend): Promise<boolean> {
    const up = b.health ? await this.get(b.health) : false
    this.lastUp.set(b.name, up)
    return up
  }

  private async get(url: string): Promise<boolean> {
    const ac = new AbortController()
    const timer = this.deps.setTimer(() => ac.abort(), HEALTH_TIMEOUT_MS)
    try {
      const res = await this.deps.fetch(url, { signal: ac.signal })
      res.body?.cancel().catch(() => undefined)
      return res.status >= 200 && res.status < 300
    } catch {
      return false
    } finally {
      this.deps.clearTimer(timer)
    }
  }

  private isFull(b: ResolvedBackend, key: string): boolean {
    return !this.sessions.get(b.name)?.has(key) && this.sessionCount(b.name) >= b.maxSessions
  }

  private fullReason(b: ResolvedBackend): string {
    return `${b.name} is full (${this.sessionCount(b.name)} sessions).`
  }

  private sessionCount(name: string): number {
    return this.sessions.get(name)?.size ?? 0
  }

  private addKey(name: string, key: string): void {
    const set = this.sessions.get(name) ?? new Set<string>()
    set.add(key)
    this.sessions.set(name, set)
  }

  private dropKey(name: string, key: string): void {
    const set = this.sessions.get(name)
    if (!set) return
    set.delete(key)
    if (set.size === 0) this.sessions.delete(name)
  }

  private isAlive(pid: number): boolean {
    try {
      this.deps.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  // A pid that already exited is not an error: the group is gone, which is what we wanted.
  private signal(pid: number, sig: NodeJS.Signals): void {
    try {
      this.deps.kill(pid, sig)
    } catch {
      // gone already
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      this.deps.setTimer(resolve, ms)
    })
  }

  private tail(logPath: string): string {
    let text: string
    try {
      text = readFileSync(logPath, 'utf8')
    } catch {
      return ''
    }
    return text.replace(/\n+$/, '').split('\n').slice(-TAIL_LINES).join('\n')
  }

  private logPath(name: string): string {
    return join(this.deps.stateDir, 'backends', `${name}.log`)
  }

  private statePath(): string {
    return join(this.deps.stateDir, 'backends', 'state.json')
  }

  private save(): void {
    const obj: Record<string, Running> = {}
    for (const [name, r] of this.running) obj[name] = { pid: r.pid, startedAt: r.startedAt }
    const path = this.statePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.tmp`, JSON.stringify(obj, null, 2))
    renameSync(`${path}.tmp`, path)
  }
}

// The real spawn for the router: detached (its own process group), output appended to the log file.
export function nodeSpawn(argv: string[], opts: { logPath: string }): SpawnHandle {
  const fd = openSync(opts.logPath, 'a')
  try {
    const child = cpSpawn(argv[0], argv.slice(1), { detached: true, stdio: ['ignore', fd, fd] })
    child.on('error', () => undefined)
    if (child.pid === undefined) throw new Error(`could not start ${argv[0]}`)
    child.unref()
    const pid = child.pid
    return {
      pid,
      onExit: cb => {
        child.once('exit', (code, signal) => cb(code, signal))
      },
    }
  } finally {
    closeSync(fd)
  }
}
