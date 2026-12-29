// `stolik update`: builds the router into dist.next, waits until the running router is quiet, swaps the folders, starts the
// new build and checks it. A build that is not ready within 45 s, or that stops within 10 s of ready, is rolled back to
// dist.prev. `stolik update --rollback` swaps dist and dist.prev back by hand.
// Folders under the repo root: dist (live), dist.next (the build in progress), dist.prev (the build before the last update),
// dist.failed (a build that was rolled back). The database copy is <stateDir>/stolik.db.pre-update (and -wal, -shm).
// Every clock, process and file call that is not local goes through UpdateDeps, so test/update.test.ts runs with fake deps.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type UpdateArgs = { now: boolean; waitMin: number; rollback: boolean }

export type UpdateDeps = {
  root: string
  stateDir: string
  unit: string
  now: () => number
  sleep: (ms: number) => Promise<void>
  alive: (pid: number) => boolean
  build: (outDir: string) => Promise<{ ok: true } | { ok: false; error: string }>
  systemctl: (args: string[]) => Promise<boolean>
  // The router's status reply (the ctl status command), or null when it is not running or not reachable.
  status: () => Promise<Record<string, unknown> | null>
  journal: () => Promise<string>
  // Overrides the database copy (the default copies stolik.db, -wal and -shm from stateDir).
  copyDb?: () => void
  out: (line: string) => void
  err: (line: string) => void
}

type Busy = { prompts: number; asks: number; spawns: number; outbound: number; inbound: number }
// quiet and why: the router's own word on whether a restart cuts something off (status `quiet` and `busyWhy`). null from
// a router that does not report them yet: the counts in busy decide alone then, as before.
type Seen = { build: string; pid: number; ready: boolean; schema: number | null; busy: Busy | null; quiet: boolean | null; why: string }

const QUIET_POLLS = 2
const POLL_MS = 2000
const READY_MS = 45_000
const SETTLE_MS = 10_000
const LOCK_FILE = 'update.lock'
const DB_FILES = ['stolik.db', 'stolik.db-wal', 'stolik.db-shm']

// The status request. `claudePid` is the Claude session this command runs under, if any: the router then leaves that
// session's own turn out of its "not quiet" (core.ts isQuiet), so an update the owner asked for from the phone does not
// wait for the session that runs it. A router of before ignores the field. When the request with the pid gets no good
// answer (the router refuses a pid it cannot check), it is asked again without: the router must not be taken for stopped.
export async function askStatus(
  send: (msg: Record<string, unknown>) => Promise<Record<string, unknown> | null>, claudePid: number | null,
): Promise<Record<string, unknown> | null> {
  const good = (r: Record<string, unknown> | null): Record<string, unknown> | null => (r && r.t === 'ctl_result' && r.ok === true ? r : null)
  if (claudePid !== null) {
    const named = good(await send({ t: 'ctl', cmd: 'status', claudePid }))
    if (named) return named
  }
  return good(await send({ t: 'ctl', cmd: 'status' }))
}

export function parseUpdateArgs(argv: string[]): UpdateArgs | string {
  const args: UpdateArgs = { now: false, waitMin: 10, rollback: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--now') args.now = true
    else if (a === '--rollback') args.rollback = true
    else if (a === '--wait') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 1) return '--wait needs a whole number of minutes, 1 or more'
      args.waitMin = n
    } else return `unknown option: ${a}`
  }
  return args
}

export async function runUpdate(args: UpdateArgs, deps: UpdateDeps): Promise<number> {
  if (args.rollback && !existsSync(join(deps.root, 'dist.prev'))) {
    deps.err('nothing to roll back to: dist.prev is missing')
    return 1
  }
  if (!takeLock(deps)) return 1
  try {
    return args.rollback ? await rollbackNow(args, deps) : await update(args, deps)
  } finally {
    releaseSignals()
    rmSync(join(deps.stateDir, LOCK_FILE), { force: true })
  }
}

// The real dependencies for the CLI. The router and the service modules load only here, so a bad config does not stop the import.
export async function realUpdateDeps(stateDir: string, out: (line: string) => void, err: (line: string) => void): Promise<UpdateDeps> {
  const { oneShot } = await import('../adapters/channel/ipc.ts')
  const { DEFAULT_UNIT } = await import('./service.ts')
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const unit = DEFAULT_UNIT
  // The Claude session this command runs under, when it does (null at a plain terminal, or when it cannot be found).
  let claudePid: number | null = null
  try {
    claudePid = (await import('../claudepid.ts')).findClaudePid()
  } catch {
    claudePid = null
  }
  return {
    root,
    stateDir,
    unit,
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    alive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
    build: async (outDir) => {
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs'), outDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      if (r.status === 0) return { ok: true }
      const lines = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').filter((l) => l.trim() !== '')
      return { ok: false, error: lines.slice(-5).join(' | ') || `exit ${r.status}` }
    },
    systemctl: async (args) => spawnSync('systemctl', ['--user', ...args], { stdio: 'ignore' }).status === 0,
    status: () => askStatus((msg) => oneShot(msg, 5000), claudePid),
    journal: async () => {
      const r = spawnSync('journalctl', ['--user', '-u', unit, '-n', '20', '--no-pager'], { encoding: 'utf8' })
      return (r.stdout ?? '').trim() || `no journal for ${unit}`
    },
    out,
    err,
  }
}

// From the stop of the router until its new start is checked, Ctrl-C, a closed terminal or a kill does not end the update: it
// would leave the router stopped. Before that point (build, wait) they end it as usual.
const HELD_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
function ignoreSignal(): void {}
function holdSignals(): void {
  for (const s of HELD_SIGNALS) process.on(s, ignoreSignal)
}
function releaseSignals(): void {
  for (const s of HELD_SIGNALS) process.off(s, ignoreSignal)
}

// ---------- the update ----------

async function update(args: UpdateArgs, deps: UpdateDeps): Promise<number> {
  const live = join(deps.root, 'dist')
  const next = join(deps.root, 'dist.next')
  const prev = join(deps.root, 'dist.prev')
  const failed = join(deps.root, 'dist.failed')

  const oldId = buildIdOf(live)
  rmDir(next)
  const built = await deps.build(next)
  if (!built.ok) {
    rmDir(next)
    deps.err(`build failed: ${built.error}`)
    return 1
  }
  const newId = buildIdOf(next)
  if (newId === null) {
    rmDir(next)
    deps.err('build failed: dist.next has no build-id')
    return 1
  }
  deps.out(`built ${newId}`)

  const quiet = await waitQuiet(args, deps)
  if (!quiet.ok) {
    rmDir(next)
    return quiet.code
  }
  const before = quiet.seen

  holdSignals()
  try {
    if (!(await deps.systemctl(['stop', deps.unit]))) throw new Error(`systemctl stop ${deps.unit} failed`)
    ;(deps.copyDb ?? (() => copyDbFiles(deps.stateDir)))()
    swap(live, next, prev)
  } catch (e) {
    // Nothing live has changed yet (swap puts dist back if it fails half way): start the old build again.
    rmDir(next)
    deps.err(`update failed before the swap, the old build is kept: ${(e as Error).message}`)
    await deps.systemctl(['start', deps.unit])
    return 1
  }

  const started = await deps.systemctl(['start', deps.unit])
  const checked = started ? await verifyBuild(deps, newId, before?.pid ?? null) : notStarted()
  if (checked.ok) {
    deps.out(`updated: ${newId}, was ${oldId ?? 'unknown'}. The old build is in dist.prev.`)
    return 0
  }

  deps.err(`update failed: ${checked.reason}. Rolling back to ${oldId ?? 'the old build'}.`)
  deps.err(await deps.journal())
  await deps.systemctl(['stop', deps.unit])
  rmDir(failed)
  renameSync(live, failed)
  renameSync(prev, live)
  const sameSchema = before?.schema != null && before.schema === checked.last?.schema
  if (!sameSchema) restoreDbFiles(deps.stateDir)

  const restarted = await deps.systemctl(['start', deps.unit])
  const back = restarted ? await verifyBuild(deps, oldId, null) : notStarted()
  if (back.ok) {
    deps.err(`rolled back to ${oldId ?? 'the old build'}. The failed build is in dist.failed.`)
    return 1
  }
  deps.err(`the old build did not come back either: ${back.reason}. The router may be down. Fix it by hand: read the journal (journalctl --user -u ${deps.unit}), then run: systemctl --user start ${deps.unit}`)
  return 2
}

// `stolik update --rollback`: swaps dist and dist.prev. The database is not touched.
async function rollbackNow(args: UpdateArgs, deps: UpdateDeps): Promise<number> {
  const live = join(deps.root, 'dist')
  const next = join(deps.root, 'dist.next')
  const prev = join(deps.root, 'dist.prev')

  const target = buildIdOf(prev)
  const quiet = await waitQuiet(args, deps)
  if (!quiet.ok) return quiet.code
  const before = quiet.seen

  holdSignals()
  if (!(await deps.systemctl(['stop', deps.unit]))) {
    deps.err(`could not stop ${deps.unit}. Nothing was changed.`)
    return 1
  }
  try {
    rmDir(next)
    renameSync(live, next)
    renameSync(prev, live)
    renameSync(next, prev)
  } catch (e) {
    deps.err(`rollback could not swap the folders: ${(e as Error).message}. Fix it by hand: dist and dist.prev are in ${deps.root}.`)
    return 2
  }

  const started = await deps.systemctl(['start', deps.unit])
  const checked = started ? await verifyBuild(deps, target, before?.pid ?? null) : notStarted()
  if (checked.ok) {
    deps.out(`rolled back to ${target ?? 'the old build'}. The build it replaced is in dist.prev.`)
    return 0
  }
  deps.err(`the rolled back build did not come up: ${checked.reason}. Fix it by hand: read the journal (journalctl --user -u ${deps.unit}), then run: systemctl --user start ${deps.unit}`)
  return 2
}

// ---------- waiting and checking ----------

type Quiet = { ok: true; seen: Seen | null } | { ok: false; code: number }

// Waits until the router reports no open prompts, asks, spawns or messages on two polls in a row. Not running: no wait.
async function waitQuiet(args: UpdateArgs, deps: UpdateDeps): Promise<Quiet> {
  const first = seen(await deps.status())
  if (first === null) return { ok: true, seen: null }
  if (args.now) return { ok: true, seen: first }
  if (first.busy === null) {
    deps.err('the running router is too old to report what it is doing. Run: stolik update --now (it stops the router even if a reply is open)')
    return { ok: false, code: 1 }
  }
  const end = deps.now() + args.waitMin * 60_000
  let quiet = 0
  let last: Seen | null = first
  let said = ''
  for (;;) {
    // A router that says it is not quiet is waited for, whatever the counts say. The counts still hold the update too:
    // they know of open prompts and asks, whose buttons a restart kills.
    const reason = last !== null && last.quiet === false ? last.why || 'the router says it is busy' : ''
    quiet = busyTotal(last) === 0 && reason === '' ? quiet + 1 : 0
    if (quiet >= QUIET_POLLS) return { ok: true, seen: last }
    if (deps.now() >= end) {
      const open = reason === '' ? describe(last) : busyTotal(last) === 0 ? reason : `${reason}; ${describe(last)}`
      deps.err(`the router is still busy after ${args.waitMin} min: ${open}. Nothing was changed. Try again later, or run: stolik update --now`)
      return { ok: false, code: 3 }
    }
    if (reason !== '' && reason !== said) deps.out(`waiting: ${reason}`)
    said = reason
    await deps.sleep(POLL_MS)
    last = seen(await deps.status())
  }
}

type Checked = { ok: true } | { ok: false; reason: string; last: Seen | null }

// The new build must report the wanted build id and ready within 45 s, then still be the same process 10 s later.
// want null accepts any build (no build-id was written).
async function verifyBuild(deps: UpdateDeps, want: string | null, oldPid: number | null): Promise<Checked> {
  const start = deps.now()
  for (;;) {
    const s = seen(await deps.status())
    if (s !== null && s.ready && (want === null || s.build === want) && (oldPid === null || s.pid !== oldPid)) {
      deps.out(`ready: pid ${s.pid}, ${s.build}`)
      await deps.sleep(SETTLE_MS)
      const again = seen(await deps.status())
      if (again === null || !again.ready || again.pid !== s.pid || (want !== null && again.build !== want)) {
        return { ok: false, reason: 'the router stopped or restarted within 10 s of ready', last: again }
      }
      return { ok: true }
    }
    if (deps.now() - start >= READY_MS) {
      return { ok: false, reason: s === null ? 'the router did not answer' : `the router reports ${s.build}, ready ${s.ready}`, last: s }
    }
    await deps.sleep(1000)
  }
}

function notStarted(): Checked {
  return { ok: false, reason: 'systemctl start failed', last: null }
}

// ---------- files, lock, status ----------

function takeLock(deps: UpdateDeps): boolean {
  const path = join(deps.stateDir, LOCK_FILE)
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8').trim())
    if (Number.isInteger(pid) && pid > 0 && deps.alive(pid)) {
      deps.err(`another update is running (pid ${pid}). Wait for it to finish, or remove ${path} if that update is gone.`)
      return false
    }
  }
  mkdirSync(deps.stateDir, { recursive: true })
  writeFileSync(path, String(process.pid))
  return true
}

function swap(live: string, next: string, prev: string): void {
  rmDir(prev)
  renameSync(live, prev)
  try {
    renameSync(next, live)
  } catch (e) {
    renameSync(prev, live)
    throw e
  }
}

function copyDbFiles(stateDir: string): void {
  for (const f of DB_FILES) {
    const src = join(stateDir, f)
    const copy = `${src}.pre-update`
    if (existsSync(src)) copyFileSync(src, copy)
    else rmSync(copy, { force: true })
  }
}

function restoreDbFiles(stateDir: string): void {
  for (const f of DB_FILES) {
    const dst = join(stateDir, f)
    const copy = `${dst}.pre-update`
    if (existsSync(copy)) copyFileSync(copy, dst)
    else rmSync(dst, { force: true })
  }
}

function buildIdOf(dir: string): string | null {
  const path = join(dir, 'build-id')
  if (!existsSync(path)) return null
  return readFileSync(path, 'utf8').trim() || null
}

function rmDir(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

function seen(reply: Record<string, unknown> | null): Seen | null {
  if (reply === null) return null
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
  const b = reply.busy
  const busy = b !== null && typeof b === 'object' ? (b as Record<string, unknown>) : null
  return {
    build: typeof reply.build === 'string' ? reply.build : '',
    pid: num(reply.pid),
    ready: reply.ready === true,
    schema: typeof reply.schema === 'number' ? reply.schema : null,
    quiet: typeof reply.quiet === 'boolean' ? reply.quiet : null,
    why: typeof reply.busyWhy === 'string' ? reply.busyWhy : '',
    busy: busy === null
      ? null
      : { prompts: num(busy.prompts), asks: num(busy.asks), spawns: num(busy.spawns), outbound: num(busy.outbound), inbound: num(busy.inbound) },
  }
}

function busyTotal(s: Seen | null): number {
  if (s === null || s.busy === null) return 0
  const b = s.busy
  return b.prompts + b.asks + b.spawns + b.outbound + b.inbound
}

function describe(s: Seen | null): string {
  if (s === null) return 'not running'
  if (s.busy === null) return 'no busy report'
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
  const b = s.busy
  return [count(b.prompts, 'prompt'), count(b.asks, 'ask'), count(b.spawns, 'spawn'), count(b.outbound, 'outbound message'), count(b.inbound, 'inbound message')].join(', ')
}
