// Backend registry for the router (stage 4a): health checks, session counts, starts and stops for the local model servers
// that profiles point at (`ResolvedBackend`, src/brain/profiles.ts). Everything that touches the OS comes in through
// `BackendDeps`, so the tests run it with a fake clock, a fake spawn and a real local HTTP server.
import { spawn as cpSpawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs'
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
  // The start time of a pid (the platform's token for "this exact process"), null when it cannot be read.
  processStart: (pid: number) => string | null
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
// The tail of a failed start reads only this many bytes from the end of the log.
const TAIL_BYTES = 4096
// A backend log over this size is cut to nothing at the next start.
const LOG_MAX_BYTES = 1024 * 1024
// A session that is restored from state.json must register again within this long, or its hold is dropped.
const RESTORED_CLAIM_MS = 5 * 60_000
// state.json: `backends` (the pids) and `holds` (session key -> backend and profile). Files without a version are the old pid-only map.
const STATE_VERSION = 2

// startedAt is the platform start token of the pid (null when it could not be read at spawn).
type Running = { pid: number; startedAt: string | null }
// One in-flight start, shared by every acquire that arrives while it runs. `keys` are the sessions it added.
type Start = { keys: Set<string>; done: Promise<AcquireResult> }
type Exit = { state: { code: number | null; signal: string | null } | null }

const fail = (reason: string): AcquireResult => ({ ok: false, reason })
// pid 0 and 1 (and negatives, which would address a process group) are never ours to signal.
const signalable = (pid: number): boolean => Number.isInteger(pid) && Math.abs(pid) > 1

export class Backends {
  private readonly deps: BackendDeps
  private readonly sessions = new Map<string, Set<string>>()
  private readonly running = new Map<string, Running>()
  private readonly starting = new Map<string, Start>()
  private readonly stopping = new Map<string, Promise<void>>()
  private readonly grace = new Map<string, { handle: unknown; endsAt: number }>()
  private readonly lastUp = new Map<string, boolean>()
  // The profile each session key runs (written to state.json with the holds).
  private readonly holdProfile = new Map<string, string>()
  // Keys restored from state.json that no register has claimed yet (see claimRestored).
  private readonly pending = new Set<string>()
  // Counts every stop that begins, so an acquire can tell that a stop ran while its health probe was in flight.
  private stops = 0

  constructor(deps: BackendDeps) {
    this.deps = deps
  }

  async acquire(name: string, key: string, profile = ''): Promise<AcquireResult> {
    const b = this.deps.backends.get(name)
    if (!b) return fail(`${name} is not a configured backend.`)
    this.cancelGrace(name)
    const r = await this.acquireNow(b, key, profile)
    if (!r.ok) this.maybeGrace(name)
    return r
  }

  release(name: string, key: string): void {
    if (!this.sessions.get(name)?.has(key)) return
    this.dropKey(name, key)
    this.maybeGrace(name)
  }

  // Releases the slot a key holds on whichever backend holds it (no profile needed). Idempotent.
  releaseKey(key: string): void {
    for (const [name, set] of this.sessions) {
      if (set.has(key)) return this.release(name, key)
    }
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

  // A register that carries a restored key takes that hold: its backend and profile. Null when the key is not pending.
  claimRestored(key: string): { backend: string; profile: string } | null {
    if (!this.pending.delete(key)) return null
    for (const [name, set] of this.sessions) {
      if (set.has(key)) return { backend: name, profile: this.holdProfile.get(key) ?? '' }
    }
    return null
  }

  // Re-adopts the backends recorded in state.json whose pid is alive and still has the start time it was spawned with.
  // A backend whose health does not answer yet (a model still loading) is kept too: stolik started it, so it must
  // still be able to stop it. A re-adopted backend with no session gets its grace timer at the end
  // of restore, so it is stopped if no session comes to use it.
  // The holds (sessions that ran before the restart) count as sessions until they register again or RESTORED_CLAIM_MS passes.
  async restore(): Promise<void> {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.statePath(), 'utf8'))
    } catch {
      return
    }
    if (!raw || typeof raw !== 'object') return
    const versioned = (raw as { version?: unknown }).version === STATE_VERSION
    const pids = versioned ? (raw as { backends?: unknown }).backends : raw
    const holds = versioned ? (raw as { holds?: unknown }).holds : undefined
    if (!pids || typeof pids !== 'object') return
    for (const [name, value] of Object.entries(pids)) {
      const b = this.deps.backends.get(name)
      const entry = value as { pid?: unknown; startedAt?: unknown }
      if (
        !b ||
        typeof entry?.pid !== 'number' ||
        !Number.isInteger(entry.pid) ||
        entry.pid <= 1 ||
        typeof entry.startedAt !== 'string'
      ) {
        this.deps.log(`${name}: dropped a bad state entry`)
        continue
      }
      const pid = entry.pid
      // Start time first, before any kill probe: a changed start time means another process owns this pid.
      const now = this.deps.processStart(pid)
      if (now === null) {
        this.deps.log(`${name}: pid ${pid} is gone, dropped`)
        continue
      }
      if (now !== entry.startedAt) {
        this.deps.log(`${name}: pid ${pid} start time changed (not the process stolik started), dropped`)
        continue
      }
      const up = await this.probe(b)
      this.running.set(name, { pid, startedAt: entry.startedAt })
      this.deps.log(`${name}: re-adopted pid ${pid}${up ? '' : ' (not answering yet)'}`)
    }
    if (holds && typeof holds === 'object') {
      for (const [key, value] of Object.entries(holds)) {
        const h = value as { backend?: unknown; profile?: unknown }
        if (key === '' || typeof h?.backend !== 'string' || !this.deps.backends.has(h.backend)) {
          this.deps.log(`hold ${key.slice(0, 12)}: bad or unknown backend in state, dropped`)
          continue
        }
        this.addKey(h.backend, key, typeof h.profile === 'string' ? h.profile : '')
        this.pending.add(key)
      }
    }
    if (this.pending.size > 0) this.deps.setTimer(() => this.dropUnclaimed(), RESTORED_CLAIM_MS)
    for (const name of this.running.keys()) this.maybeGrace(name)
    this.save()
  }

  // The restored holds that no session registered for in time are released; a backend left idle gets its grace timer.
  private dropUnclaimed(): void {
    const names = new Set<string>()
    for (const key of [...this.pending]) {
      for (const [name, set] of this.sessions) {
        if (!set.has(key)) continue
        this.dropKey(name, key)
        names.add(name)
      }
    }
    this.pending.clear()
    for (const name of names) this.maybeGrace(name)
  }

  private admit(b: ResolvedBackend, key: string, profile: string): AcquireResult {
    if (this.isFull(b, key)) return fail(this.fullReason(b))
    this.addKey(b.name, key, profile)
    return { ok: true }
  }

  private async acquireNow(b: ResolvedBackend, key: string, profile: string): Promise<AcquireResult> {
    const name = b.name
    await this.waitStopped(name)
    const stopsBefore = this.stops
    if (await this.probe(b)) {
      if (this.stops === stopsBefore) return this.admit(b, key, profile)
      // A stop began while the probe was in flight, so its answer may be stale: wait for the stop and probe again.
      await this.waitStopped(name)
      if (await this.probe(b)) return this.admit(b, key, profile)
    }
    const joined = this.join(b, key, profile)
    if (joined) return joined
    // Re-checked after the await: another acquire may have started the backend meanwhile.
    if (b.desk === 'refuse' && (await this.currentMode()) === 'desk') {
      return fail(`${name} is off and the PC is in desk mode.`)
    }
    const joinedLate = this.join(b, key, profile)
    if (joinedLate) return joinedLate
    if (this.isFull(b, key)) return fail(this.fullReason(b))
    if (!b.start) return fail(`${name} is not running and has no start command.`)
    const own = this.running.get(name)
    // A process stolik started is still alive but not answering: wait for it, never spawn a second one beside it.
    if (own && this.isAlive(own.pid)) return this.begin(b, key, profile, entry => this.awaitHealth(b, entry, own, null))
    return this.begin(b, key, profile, entry => this.start(b, entry))
  }

  // Runs `run` as the one in-flight start of the backend; later acquires join it through `starting`.
  private begin(b: ResolvedBackend, key: string, profile: string, run: (entry: Start) => Promise<AcquireResult>): Promise<AcquireResult> {
    let settle: (r: AcquireResult) => void = () => undefined
    const done = new Promise<AcquireResult>(res => {
      settle = res
    })
    const entry: Start = { keys: new Set([key]), done }
    this.addKey(b.name, key, profile)
    this.starting.set(b.name, entry)
    void run(entry).then(settle)
    return done
  }

  // Joins a start already in flight, or null when none runs.
  private join(b: ResolvedBackend, key: string, profile: string): Promise<AcquireResult> | null {
    const inflight = this.starting.get(b.name)
    if (!inflight) return null
    if (this.isFull(b, key)) return Promise.resolve(fail(this.fullReason(b)))
    this.addKey(b.name, key, profile)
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
    const own: Running = { pid, startedAt: this.deps.processStart(pid) }
    const exit: Exit = { state: null }
    handle.onExit((code, signal) => {
      exit.state = { code, signal }
      if (this.running.get(name)?.pid === pid) {
        this.forget(name, pid)
        this.cancelGrace(name)
      }
    })
    this.running.set(name, own)
    this.save()
    this.deps.log(`${name}: started (pid ${pid})`)
    return this.awaitHealth(b, entry, own, exit)
  }

  // Polls until the backend answers (started), its process is gone (failed) or the start time runs out.
  // `exit` is set for a process this start spawned; null for one stolik started earlier, checked with signal 0.
  private async awaitHealth(b: ResolvedBackend, entry: Start, own: Running, exit: Exit | null): Promise<AcquireResult> {
    const name = b.name
    const deadline = this.deps.now() + b.startTimeoutSec * 1000
    for (;;) {
      await this.sleep(POLL_MS)
      if (await this.probe(b)) return this.started(b, entry)
      const gone = exit ? exit.state !== null : !this.isAlive(own.pid)
      if (gone) {
        this.forget(name, own.pid)
        return this.failStart(b, entry, `${name} failed to start: ${this.tail(this.logPath(name))}`)
      }
      if (this.deps.now() >= deadline) {
        if (!exit) return this.failStart(b, entry, `${name} is running but not answering.`)
        void this.reap(b, own)
        return this.failStart(b, entry, `${name} did not answer within ${b.startTimeoutSec}s.`)
      }
    }
  }

  private started(b: ResolvedBackend, entry: Start): AcquireResult {
    if (this.starting.get(b.name) === entry) this.starting.delete(b.name)
    this.deps.log(`${b.name}: answering`)
    if (this.sessionCount(b.name) === 0) this.maybeGrace(b.name)
    return { ok: true }
  }

  // Ends a failed start: its sessions are dropped. The process itself is reaped by its exit handler or reap().
  private failStart(b: ResolvedBackend, entry: Start, reason: string): AcquireResult {
    this.cancelGrace(b.name)
    for (const key of entry.keys) this.dropKey(b.name, key)
    if (this.starting.get(b.name) === entry) this.starting.delete(b.name)
    this.deps.log(reason)
    return fail(reason)
  }

  // Kills a process this start spawned that never answered, and waits for its group to die (a retry waits for it).
  private async reap(b: ResolvedBackend, own: Running): Promise<void> {
    await this.trackStop(b.name, this.terminateGroup(own.pid, own.startedAt))
    this.forget(b.name, own.pid)
  }

  // The grace timer is armed once the last session is gone and stolik started the process.
  private maybeGrace(name: string): void {
    if (this.sessionCount(name) > 0 || !this.running.has(name) || this.starting.has(name) || this.grace.has(name)) return
    const b = this.deps.backends.get(name)
    if (!b) return
    const endsAt = this.deps.now() + b.graceMinutes * 60_000
    const handle = this.deps.setTimer(() => {
      this.grace.delete(name)
      if (this.sessionCount(name) > 0 || this.starting.has(name)) return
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
    return this.trackStop(name, this.doStop(b, r))
  }

  // Records a stop as the backend's current one until it settles; a second stop waits for it instead of starting its own.
  private trackStop(name: string, p: Promise<void>): Promise<void> {
    this.stops++
    const tracked: Promise<void> = p.finally(() => {
      if (this.stopping.get(name) === tracked) this.stopping.delete(name)
    })
    this.stopping.set(name, tracked)
    return tracked
  }

  // Waits for a stop in flight, at most twice (a stop can be followed by another one).
  private async waitStopped(name: string): Promise<void> {
    for (let i = 0; i < 2; i++) {
      const p = this.stopping.get(name)
      if (!p) return
      await p
    }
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
    }
    // Still runs after a stop command: a no-op when the group is already gone, otherwise the group gets the signals.
    await this.terminateGroup(r.pid, r.startedAt)
    this.forget(name, r.pid)
  }

  // SIGTERM the process group, then SIGKILL it if it is still alive after STOP_WAIT_MS (polled in 1 s steps).
  // Signals only go to a group whose leader still has the start time stolik recorded (or none was recorded).
  private async terminateGroup(pid: number, startedAt: string | null): Promise<void> {
    if (!this.isOurs(pid, startedAt)) {
      this.deps.log(`pid ${pid} is no longer the process stolik started, not signalled`)
      return
    }
    if (!this.isAlive(-pid)) return
    this.signal(-pid, 'SIGTERM')
    for (let waited = 0; waited < STOP_WAIT_MS && this.isAlive(-pid); waited += STOP_STEP_MS) {
      await this.sleep(STOP_STEP_MS)
    }
    if (this.isAlive(-pid) && this.isOurs(pid, startedAt)) this.signal(-pid, 'SIGKILL')
  }

  // True when the pid still is the process stolik recorded: same start time, or no start time was ever recorded
  // (or the process is gone, which leaves nothing to tell apart).
  private isOurs(pid: number, startedAt: string | null): boolean {
    if (startedAt === null) return true
    const now = this.deps.processStart(pid)
    return now === null || now === startedAt
  }

  private forget(name: string, pid: number): void {
    if (this.running.get(name)?.pid !== pid) return
    this.running.delete(name)
    this.save()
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

  private addKey(name: string, key: string, profile = ''): void {
    const set = this.sessions.get(name) ?? new Set<string>()
    set.add(key)
    this.sessions.set(name, set)
    this.holdProfile.set(key, profile)
    this.save()
  }

  private dropKey(name: string, key: string): void {
    const set = this.sessions.get(name)
    if (!set) return
    set.delete(key)
    this.pending.delete(key)
    this.holdProfile.delete(key)
    if (set.size === 0) this.sessions.delete(name)
    this.save()
  }

  private isAlive(pid: number): boolean {
    if (!signalable(pid)) return false
    try {
      this.deps.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  // A pid that already exited is not an error: the group is gone, which is what we wanted.
  private signal(pid: number, sig: NodeJS.Signals): void {
    if (!signalable(pid)) return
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
    let fd: number
    try {
      fd = openSync(logPath, 'r')
    } catch {
      return ''
    }
    try {
      const start = Math.max(0, statSync(logPath).size - TAIL_BYTES)
      const buf = Buffer.alloc(TAIL_BYTES)
      const n = readSync(fd, buf, 0, TAIL_BYTES, start)
      text = buf.subarray(0, n).toString('utf8')
    } catch {
      return ''
    } finally {
      closeSync(fd)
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
    const backends: Record<string, Running> = {}
    for (const [name, r] of this.running) backends[name] = { pid: r.pid, startedAt: r.startedAt }
    const holds: Record<string, { backend: string; profile: string }> = {}
    for (const [name, set] of this.sessions) {
      for (const key of set) holds[key] = { backend: name, profile: this.holdProfile.get(key) ?? '' }
    }
    const path = this.statePath()
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(`${path}.tmp`, JSON.stringify({ version: STATE_VERSION, backends, holds }, null, 2))
    renameSync(`${path}.tmp`, path)
  }
}

// The real spawn for the router: detached (its own process group), output appended to the log file.
export function nodeSpawn(argv: string[], opts: { logPath: string }): SpawnHandle {
  // A log that grew past LOG_MAX_BYTES is cut to nothing at each start: it keeps only the current run.
  try {
    if (statSync(opts.logPath).size > LOG_MAX_BYTES) truncateSync(opts.logPath)
  } catch {
    // no log yet
  }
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
