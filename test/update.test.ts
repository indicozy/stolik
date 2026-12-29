import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { askStatus, runUpdate, parseUpdateArgs, type UpdateDeps, type UpdateArgs } from '../src/cli/update.ts'

const OLD = 'old-1 2026-01-01T00:00:00.000Z'

type Opts = {
  // Busy totals (prompts) the old router reports on each poll before it is stopped; then quiet.
  busy?: number[]
  // The old router reports busy forever.
  busyForever?: boolean
  // The router is too old to report busy.
  noBusy?: boolean
  // No router is running.
  notRunning?: boolean
  buildFail?: boolean
  // The new build comes up ready (default true).
  newReady?: boolean
  // The old build comes up ready again after a rollback (default true).
  oldReady?: boolean
  // The new router changes its pid on its second status poll (a crash within the 10 s recheck).
  crashAfterReady?: boolean
  oldSchema?: number
  newSchema?: number
  // copyDb throws: the throw comes between stop and start.
  copyFails?: boolean
  // Pids that are alive (for the lock).
  alivePids?: number[]
  // A lock file is already there with this content.
  lock?: string
}

function world(opts: Opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'update-test-'))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'build-id'), OLD + '\n')
  writeFileSync(join(state, 'stolik.db'), 'old-db')
  if (opts.lock !== undefined) writeFileSync(join(state, 'update.lock'), opts.lock)

  let t = 0
  let n = 0
  let pid = 100
  let running = !opts.notRunning
  let build = OLD
  let statusCalls = 0
  const busyQueue = [...(opts.busy ?? [])]
  const calls: string[] = []
  const out: string[] = []
  const err: string[] = []
  const schemaOf = (b: string) => (b.startsWith('new') ? (opts.newSchema ?? 3) : (opts.oldSchema ?? 3))
  const readyOf = (b: string) => (b.startsWith('new') ? (opts.newReady ?? true) : (opts.oldReady ?? true))

  const deps: UpdateDeps = {
    root,
    stateDir: state,
    unit: 'stolik',
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
    alive: (p: number) => (opts.alivePids ?? []).includes(p),
    build: async (outDir: string) => {
      mkdirSync(outDir, { recursive: true })
      if (opts.buildFail) return { ok: false, error: 'tsc: error TS2304' }
      n += 1
      writeFileSync(join(outDir, 'build-id'), `new-${n} 2026-01-02T00:00:00.000Z\n`)
      return { ok: true }
    },
    systemctl: async (args: string[]) => {
      calls.push(args[0])
      if (args[0] === 'stop') running = false
      if (args[0] === 'start') {
        running = true
        build = readFileSync(join(root, 'dist', 'build-id'), 'utf8').trim()
        pid += 1
        statusCalls = 0
        // A new build migrates the database on its first start.
        if (build.startsWith('new')) writeFileSync(join(state, 'stolik.db'), 'migrated')
      }
      return true
    },
    status: async () => {
      if (!running) return null
      statusCalls += 1
      if (opts.crashAfterReady && build.startsWith('new') && statusCalls >= 2) pid += 1
      const reply: Record<string, unknown> = {
        ok: true,
        locked: false,
        build,
        pid,
        ready: readyOf(build),
        schema: schemaOf(build),
      }
      if (!opts.noBusy) {
        const prompts = opts.busyForever ? 1 : (busyQueue.shift() ?? 0)
        reply.busy = { prompts, asks: 0, spawns: 0, outbound: 0, inbound: 0 }
      }
      return reply
    },
    journal: async () => 'journal line 1\njournal line 2',
    copyDb: opts.copyFails
      ? () => {
          throw new Error('disk full')
        }
      : undefined,
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
  }
  const liveBuild = () => readFileSync(join(root, 'dist', 'build-id'), 'utf8').trim()
  const has = (name: string) => existsSync(join(root, name))
  return { deps, root, state, calls, out, err, liveBuild, has, pidNow: () => pid, dbText: () => readFileSync(join(state, 'stolik.db'), 'utf8') }
}

const base: UpdateArgs = { now: false, waitMin: 10, rollback: false }

test('update: success swaps the build, restarts, and keeps the old one as dist.prev', async () => {
  const w = world()
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.match(w.liveBuild(), /^new-1 /)
  assert.equal(readFileSync(join(w.root, 'dist.prev', 'build-id'), 'utf8').trim(), OLD)
  assert.equal(w.has('dist.next'), false)
  assert.equal(w.has('dist.failed'), false)
  assert.deepEqual(w.calls, ['stop', 'start'])
  assert.ok(existsSync(join(w.state, 'stolik.db.pre-update')), 'the database copy is taken')
  assert.equal(readFileSync(join(w.state, 'stolik.db.pre-update'), 'utf8'), 'old-db')
  assert.ok(w.out.some((l) => /new-1/.test(l)), 'prints the new build')
  assert.equal(w.state.includes('update.lock') && existsSync(join(w.state, 'update.lock')), false, 'the lock is released')
})

test('update: a failed build stops before anything live changes', async () => {
  const w = world({ buildFail: true })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.deepEqual(w.calls, [], 'the unit is not touched')
  assert.equal(w.liveBuild(), OLD)
  assert.equal(w.has('dist.next'), false, 'dist.next is removed')
  assert.equal(w.has('dist.prev'), false)
  assert.ok(w.err.some((l) => /build failed/.test(l) && /TS2304/.test(l)))
})

test('update: waits while busy, then swaps once the router is quiet twice in a row', async () => {
  const w = world({ busy: [1, 1, 0, 0] })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.deepEqual(w.calls, ['stop', 'start'])
  assert.match(w.liveBuild(), /^new-1 /)
})

test('update: wait timeout prints what is open, removes dist.next, exits 3 and leaves the unit running', async () => {
  const w = world({ busyForever: true })
  const code = await runUpdate({ ...base, waitMin: 1 }, w.deps)
  assert.equal(code, 3)
  assert.deepEqual(w.calls, [], 'the unit is not stopped')
  assert.equal(w.has('dist.next'), false)
  assert.equal(w.liveBuild(), OLD)
  assert.ok(w.out.concat(w.err).some((l) => /1 prompt/.test(l)), 'says what is open')
})

test('update: --now skips the wait', async () => {
  const w = world({ busyForever: true })
  const code = await runUpdate({ ...base, now: true }, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.deepEqual(w.calls, ['stop', 'start'])
})

test('update: a router too old to report busy is refused without --now', async () => {
  const w = world({ noBusy: true })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.deepEqual(w.calls, [])
  assert.equal(w.has('dist.next'), false)
  assert.ok(w.err.some((l) => /--now/.test(l)))
  const forced = world({ noBusy: true })
  assert.equal(await runUpdate({ ...base, now: true }, forced.deps), 0, forced.err.join('\n'))
})

test('update: a router that is not running needs no wait', async () => {
  const w = world({ notRunning: true, busyForever: true })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.deepEqual(w.calls, ['stop', 'start'])
})

test('update: a new build that is not ready in 45 s is rolled back', async () => {
  const w = world({ newReady: false })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.equal(w.liveBuild(), OLD, 'the old build is live again')
  assert.match(readFileSync(join(w.root, 'dist.failed', 'build-id'), 'utf8'), /^new-1 /)
  assert.deepEqual(w.calls, ['stop', 'start', 'stop', 'start'])
  assert.ok(w.err.some((l) => /journal line 2/.test(l) || /journal line 2/.test(w.out.join('\n'))), 'prints the journal')
})

test('update: a crash within 10 s of ready is rolled back', async () => {
  const w = world({ crashAfterReady: true })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.equal(w.liveBuild(), OLD)
  assert.deepEqual(w.calls, ['stop', 'start', 'stop', 'start'])
})

test('update: rollback that also fails exits 2 and says how to recover', async () => {
  const w = world({ newReady: false, oldReady: false })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 2)
  assert.ok(w.err.some((l) => /by hand/.test(l)), 'says how to recover by hand')
})

test('update: a throw between stop and start still starts the unit on a complete dist', async () => {
  const w = world({ copyFails: true })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.deepEqual(w.calls, ['stop', 'start'], 'the unit is started again')
  assert.equal(w.liveBuild(), OLD)
  assert.equal(w.has('dist.next'), false)
  assert.equal(w.has('dist.prev'), false, 'no half swap is left')
})

test('update: the database is restored only when the schema number changed', async () => {
  const changed = world({ newReady: false, newSchema: 4, oldSchema: 3 })
  assert.equal(await runUpdate(base, changed.deps), 1)
  assert.equal(changed.dbText(), 'old-db', 'schema changed: the copy is restored')

  const same = world({ newReady: false, newSchema: 3, oldSchema: 3 })
  assert.equal(await runUpdate(base, same.deps), 1)
  assert.equal(same.dbText(), 'migrated', 'schema unchanged: the database is left alone')
})

test('update: a stale lock (dead pid) is taken over', async () => {
  const w = world({ lock: '424242' })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.equal(existsSync(join(w.state, 'update.lock')), false)
})

test('update: a live lock refuses a second update', async () => {
  const w = world({ lock: '777', alivePids: [777] })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 1)
  assert.deepEqual(w.calls, [])
  assert.ok(w.err.some((l) => /777/.test(l)))
  assert.equal(readFileSync(join(w.state, 'update.lock'), 'utf8'), '777', 'the other update lock is not removed')
})

test('update --rollback: swaps dist and dist.prev and verifies the old build', async () => {
  const w = world()
  assert.equal(await runUpdate(base, w.deps), 0)
  const back = await runUpdate({ ...base, rollback: true, now: true }, w.deps)
  assert.equal(back, 0, w.err.join('\n'))
  assert.equal(w.liveBuild(), OLD)
  assert.match(readFileSync(join(w.root, 'dist.prev', 'build-id'), 'utf8'), /^new-1 /)
})

test('update --rollback: refuses when there is no dist.prev', async () => {
  const w = world()
  assert.equal(await runUpdate({ ...base, rollback: true }, w.deps), 1)
  assert.deepEqual(w.calls, [])
  assert.ok(w.err.some((l) => /dist\.prev/.test(l)))
})

test('parseUpdateArgs: flags and defaults', () => {
  assert.deepEqual(parseUpdateArgs([]), { now: false, waitMin: 10, rollback: false })
  assert.deepEqual(parseUpdateArgs(['--now']), { now: true, waitMin: 10, rollback: false })
  assert.deepEqual(parseUpdateArgs(['--wait', '3']), { now: false, waitMin: 3, rollback: false })
  assert.deepEqual(parseUpdateArgs(['--rollback']), { now: false, waitMin: 10, rollback: true })
  assert.equal(typeof parseUpdateArgs(['--wait', 'x']), 'string')
  assert.equal(typeof parseUpdateArgs(['--bogus']), 'string')
})

test('a signal ends the update only before the router is stopped: from the stop on it is held, and released at the end', async () => {
  const w = world({ busy: [1, 0, 0] })
  const held: Array<[string, boolean]> = []
  const base = process.listenerCount('SIGINT')
  const note = (at: string) => held.push([at, ['SIGINT', 'SIGTERM', 'SIGHUP'].every((s) => process.listenerCount(s) > (s === 'SIGINT' ? base : 0))])
  const deps: UpdateDeps = {
    ...w.deps,
    build: async (dir) => { note('build'); return w.deps.build(dir) },
    systemctl: async (args) => { note(args[0]); return w.deps.systemctl(args) },
  }
  assert.equal(await runUpdate({ now: false, waitMin: 10, rollback: false }, deps), 0)
  assert.deepEqual(held, [['build', false], ['stop', true], ['start', true]])
  assert.equal(process.listenerCount('SIGINT'), base, 'released at the end')
})

// ---------- the router's own word: status `quiet` and `busyWhy` ----------

// The world's status with the fields of a router that knows isQuiet: not quiet for the first `polls` answers.
function saysBusy(w: ReturnType<typeof world>, polls: number, why = 'proj is working on a message from the phone'): UpdateDeps {
  let n = 0
  return {
    ...w.deps,
    status: async () => {
      const r = await w.deps.status()
      if (r === null) return null
      const busy = n++ < polls
      return { ...r, quiet: !busy, busyWhy: busy ? why : '' }
    },
  }
}

test('update: a router that says it is not quiet is waited for, though its counts are zero; the reason is printed once', async () => {
  const w = world()
  const code = await runUpdate(base, saysBusy(w, 3))
  assert.equal(code, 0, w.err.join('\n'))
  assert.deepEqual(w.calls, ['stop', 'start'])
  assert.deepEqual(w.out.filter((l) => l.startsWith('waiting')), ['waiting: proj is working on a message from the phone'])
})

test('update: when the wait ends it stops as before, with the reason, and names --now', async () => {
  const w = world()
  const code = await runUpdate({ ...base, waitMin: 5 }, saysBusy(w, Number.POSITIVE_INFINITY))
  assert.equal(code, 3)
  assert.deepEqual(w.calls, [], 'the unit is not stopped')
  assert.equal(w.liveBuild(), OLD)
  assert.equal(w.has('dist.next'), false)
  assert.deepEqual(w.err.filter((l) => /still busy/.test(l)), [
    'the router is still busy after 5 min: proj is working on a message from the phone. Nothing was changed. Try again later, or run: stolik update --now',
  ])
})

test('update: a status reply without `quiet` (the router of before) is judged by its counts alone, as before', async () => {
  const w = world({ busy: [1, 1, 0, 0] })
  const code = await runUpdate(base, w.deps)
  assert.equal(code, 0, w.err.join('\n'))
  assert.deepEqual(w.out.filter((l) => l.startsWith('waiting')), [])
  const forever = world({ busyForever: true })
  assert.equal(await runUpdate({ ...base, waitMin: 1 }, forever.deps), 3)
  assert.deepEqual(forever.err.filter((l) => /still busy/.test(l)), [
    'the router is still busy after 1 min: 1 prompt, 0 asks, 0 spawns, 0 outbound messages, 0 inbound messages. Nothing was changed. Try again later, or run: stolik update --now',
  ])
})

test('update: quiet by its own word and busy by the counts still waits (an open prompt)', async () => {
  const w = world({ busy: [1, 0, 0] })
  assert.equal(await runUpdate(base, saysBusy(w, 0)), 0)
  assert.deepEqual(w.calls, ['stop', 'start'])
})

// ---------- the status request names the session that runs the update ----------

test('update: the status request carries the claude pid the command runs under; with none it is the request of before', async () => {
  const asked: Array<Record<string, unknown>> = []
  const send = async (msg: Record<string, unknown>) => {
    asked.push(msg)
    return { t: 'ctl_result', ok: true, quiet: true }
  }
  assert.deepEqual(await askStatus(send, 4242), { t: 'ctl_result', ok: true, quiet: true })
  assert.deepEqual(await askStatus(send, null), { t: 'ctl_result', ok: true, quiet: true })
  assert.deepEqual(asked, [{ t: 'ctl', cmd: 'status', claudePid: 4242 }, { t: 'ctl', cmd: 'status' }])
})

test('update: a router that does not answer the request with a pid is asked again without it, so it is not taken for stopped', async () => {
  const asked: Array<Record<string, unknown>> = []
  const send = async (msg: Record<string, unknown>) => {
    asked.push(msg)
    return 'claudePid' in msg ? null : { t: 'ctl_result', ok: true }
  }
  assert.deepEqual(await askStatus(send, 4242), { t: 'ctl_result', ok: true })
  assert.deepEqual(asked, [{ t: 'ctl', cmd: 'status', claudePid: 4242 }, { t: 'ctl', cmd: 'status' }])
  assert.equal(await askStatus(async () => null, null), null)
  assert.equal(await askStatus(async () => ({ t: 'ctl_result', ok: false }), 4242), null)
})
