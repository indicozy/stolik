// Backend registry (src/router/backends.ts): health, session counts, starts and stops. The OS parts are fakes: a fake
// clock (timers fire only when the test advances it), a fake spawn and kill (processes are records), and a real
// node:http server on 127.0.0.1 that the test brings up and down. Import the isolation helper first.
import './helpers/isolate.ts'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { it } from 'node:test'
import type { ResolvedBackend } from '../src/brain/profiles.ts'
import { Backends, type BackendDeps, nodeSpawn, type SpawnHandle } from '../src/router/backends.ts'

type Exit = (code: number | null, signal: string | null) => void
type Proc = { pid: number; kind: 'start' | 'stop' | 'child'; alive: boolean; ignoreTerm: boolean; exits: Exit[]; group?: number }
type Timer = { at: number; id: number; cb: () => void }
type StartMode = 'healthy' | 'hang' | 'fail' | 'throw'

async function harness(opts: { mode?: 'desk' | 'away'; modeThrows?: boolean } = {}) {
  const root = mkdtempSync(join(import.meta.dirname, '.tmp-backends-'))
  const stateDir = join(root, 'state')
  mkdirSync(stateDir, { recursive: true })
  const st = {
    up: false,
    t: 0,
    inflight: 0,
    mode: opts.mode ?? ('away' as 'desk' | 'away'),
    nextPid: 40000,
    procs: [] as Proc[],
    spawns: [] as { argv: string[]; logPath: string; aliveAtSpawn: number }[],
    kills: [] as { pid: number; sig: string; at: number }[],
    // Every kill call, signal 0 included.
    calls: [] as { pid: number; sig: 0 | NodeJS.Signals }[],
    // When set, a started process also leaves a child in its group that ignores SIGTERM (an orphan).
    orphan: false,
    // When false, the stop argv does not take the started processes down.
    stopKills: true,
    // One-shot: the next health probe waits for this gate (outside the in-flight count), then answers 200.
    gate: null as Promise<void> | null,
    timers: [] as Timer[],
    timerId: 1,
    startMode: 'healthy' as StartMode,
    ignoreTerm: false,
    stopArgv: null as string[] | null,
    logs: [] as string[],
  }

  const server: Server = createServer((_req, res) => {
    res.setHeader('connection', 'close')
    res.statusCode = st.up ? 200 : 503
    res.end('ok')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  // Lets every real fetch finish before the fake clock moves on, so timers never cut a probe short.
  const settle = async (): Promise<void> => {
    const deadline = Date.now() + 5000
    let quiet = 0
    while (quiet < 2) {
      if (Date.now() > deadline) throw new Error('settle: timed out')
      await new Promise<void>(resolve => (st.inflight > 0 ? setTimeout(resolve, 1) : setImmediate(resolve)))
      quiet = st.inflight === 0 ? quiet + 1 : 0
    }
  }

  const advance = async (ms: number): Promise<void> => {
    const target = st.t + ms
    for (;;) {
      await settle()
      const due = st.timers
        .filter(x => x.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!due) break
      st.timers = st.timers.filter(x => x !== due)
      st.t = due.at
      due.cb()
    }
    st.t = target
    await settle()
  }

  // Advances in 2 s steps until the promise settles (the start loop polls every 2 s).
  const drive = async <T>(p: Promise<T>): Promise<T> => {
    let done = false
    void p.then(
      () => (done = true),
      () => (done = true),
    )
    for (let i = 0; i < 200 && !done; i++) await advance(2000)
    assert.ok(done, 'drive: promise never settled')
    return p
  }

  const fetchFn = (async (url: string, init?: RequestInit) => {
    const gate = st.gate
    if (gate) {
      st.gate = null
      await gate
      return new Response('ok', { status: 200 })
    }
    st.inflight++
    try {
      return await fetch(url, init)
    } finally {
      st.inflight--
    }
  }) as typeof fetch

  const die = (p: Proc, code: number | null, signal: string | null): void => {
    if (!p.alive) return
    p.alive = false
    for (const cb of p.exits) cb(code, signal)
  }

  const newProc = (kind: Proc['kind'], ignoreTerm: boolean): Proc => {
    const p: Proc = { pid: st.nextPid++, kind, alive: true, ignoreTerm, exits: [] }
    st.procs.push(p)
    return p
  }

  const spawn = (argv: string[], o: { logPath: string }): SpawnHandle => {
    const aliveAtSpawn = st.procs.filter(x => x.kind === 'start' && x.alive).length
    st.spawns.push({ argv, logPath: o.logPath, aliveAtSpawn })
    if (st.stopArgv && JSON.stringify(argv) === JSON.stringify(st.stopArgv)) {
      // A stop command: it takes the started processes and the server down, then exits.
      const stopProc = newProc('stop', false)
      setImmediate(() => {
        if (st.stopKills) for (const p of st.procs) if (p.kind === 'start') die(p, null, 'SIGTERM')
        st.up = false
        die(stopProc, 0, null)
      })
      return { pid: stopProc.pid, onExit: cb => stopProc.exits.push(cb) }
    }
    if (st.startMode === 'throw') {
      appendFileSync(o.logPath, 'boom\n')
      throw new Error('spawn EACCES')
    }
    const p = newProc('start', st.ignoreTerm)
    if (st.orphan) {
      const child = newProc('child', true)
      child.group = p.pid
    }
    if (st.startMode === 'healthy') setImmediate(() => (st.up = true))
    if (st.startMode === 'fail') {
      appendFileSync(o.logPath, Array.from({ length: 7 }, (_, i) => `line${i + 1}`).join('\n') + '\n')
      setImmediate(() => die(p, 1, null))
    }
    return { pid: p.pid, onExit: cb => p.exits.push(cb) }
  }

  const kill = (pid: number, sig: 0 | NodeJS.Signals): void => {
    st.calls.push({ pid, sig })
    // A negative pid addresses the group -pid: its leader and every process that has that group.
    const members = pid < 0
      ? st.procs.filter(x => x.alive && (x.pid === -pid || x.group === -pid))
      : st.procs.filter(x => x.alive && x.pid === pid)
    if (members.length === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
    if (sig === 0) return
    st.kills.push({ pid, sig, at: st.t })
    for (const p of members) {
      if (sig === 'SIGTERM' && p.ignoreTerm) continue
      if (p.kind === 'start') st.up = false
      die(p, null, sig)
    }
  }

  const deps = {
    stateDir,
    resourceMode: async () => {
      if (opts.modeThrows) throw new Error('mode unreadable')
      return st.mode
    },
    fetch: fetchFn,
    spawn,
    kill,
    processStart: (pid: number): string | null => {
      const p = st.procs.find(x => x.pid === pid)
      return p && p.alive ? `start-${pid}` : null
    },
    now: () => st.t,
    setTimer: (cb: () => void, ms: number) => {
      const id = st.timerId++
      st.timers.push({ at: st.t + ms, id, cb })
      return id
    },
    clearTimer: (handle: unknown) => {
      st.timers = st.timers.filter(x => x.id !== handle)
    },
    log: (line: string) => st.logs.push(line),
  }

  return {
    st,
    base,
    stateDir,
    settle,
    advance,
    drive,
    cfg: (over: Partial<ResolvedBackend> = {}): ResolvedBackend => ({
      name: 'big',
      start: ['srv', '--x'],
      stop: null,
      health: `${base}/health`,
      launchPrefix: ['pre'],
      desk: 'allow',
      maxSessions: 2,
      graceMinutes: 1,
      startTimeoutSec: 10,
      ...over,
    }),
    open: (...list: ResolvedBackend[]): Backends => {
      const backends = new Map(list.map(b => [b.name, b]))
      return new Backends({ ...deps, backends } as BackendDeps)
    },
    addLive: (): number => {
      const p = newProc('start', false)
      return p.pid
    },
    // The process dies on its own (its exit handlers run, no kill call is made).
    crash: (pid: number): void => {
      st.up = false
      const p = st.procs.find(x => x.pid === pid)
      if (p) die(p, 1, null)
    },
    writeState: (obj: unknown): void => {
      mkdirSync(join(stateDir, 'backends'), { recursive: true })
      writeFileSync(join(stateDir, 'backends', 'state.json'), JSON.stringify(obj))
    },
    readState: (): unknown => JSON.parse(readFileSync(join(stateDir, 'backends', 'state.json'), 'utf8')),
    close: async (): Promise<void> => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(root, { recursive: true, force: true })
    },
  }
}

async function closedPortUrl(): Promise<string> {
  const s = createServer()
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>(resolve => s.close(() => resolve()))
  return `http://127.0.0.1:${port}/health`
}

const sigs = (h: { st: { kills: { pid: number; sig: string }[] } }) => h.st.kills.map(k => [k.pid, k.sig])

it('a backend that answers is counted without a spawn', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const b = h.open(h.cfg())
  assert.deepEqual(await b.acquire('big', 'k1'), { ok: true })
  assert.equal(b.status('big').sessions, 1)
  assert.equal(b.status('big').up, true)
  assert.equal(h.st.spawns.length, 0)
})

it('a backend that is down with no start command is refused (also when the port is closed)', async t => {
  const h = await harness()
  t.after(() => h.close())
  const reason = 'big is not running and has no start command.'
  assert.deepEqual(await h.open(h.cfg({ start: null })).acquire('big', 'k1'), { ok: false, reason })
  const dead = h.open(h.cfg({ start: null, health: await closedPortUrl() }))
  assert.deepEqual(await dead.acquire('big', 'k1'), { ok: false, reason })
  assert.equal(h.st.spawns.length, 0)
})

it('a desk-refused backend is not started in desk mode, and is started once away', async t => {
  const h = await harness({ mode: 'desk' })
  t.after(() => h.close())
  const b = h.open(h.cfg({ desk: 'refuse' }))
  assert.deepEqual(await b.acquire('big', 'k1'), { ok: false, reason: 'big is off and the PC is in desk mode.' })
  assert.equal(h.st.spawns.length, 0)
  h.st.mode = 'away'
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: true })
  assert.equal(h.st.spawns.length, 1)
})

it('a desk-allowed backend starts in desk mode', async t => {
  const h = await harness({ mode: 'desk' })
  t.after(() => h.close())
  const b = h.open(h.cfg({ desk: 'allow' }))
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: true })
  assert.equal(h.st.spawns.length, 1)
})

it('a full backend refuses new keys; a repeated key does not count twice', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const up = h.open(h.cfg({ maxSessions: 1 }))
  assert.deepEqual(await up.acquire('big', 'k1'), { ok: true })
  assert.deepEqual(await up.acquire('big', 'k2'), { ok: false, reason: 'big is full (1 sessions).' })
  assert.deepEqual(await up.acquire('big', 'k1'), { ok: true })
  assert.equal(up.status('big').sessions, 1)
})

it('a full backend refuses a key that would join a start in flight', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ maxSessions: 1 }))
  const first = b.acquire('big', 'k1')
  await h.settle()
  assert.deepEqual(await b.acquire('big', 'k2'), { ok: false, reason: 'big is full (1 sessions).' })
  assert.deepEqual(await h.drive(first), { ok: true })
})

it('a start brings the backend up and records the process', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg())
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: true })
  assert.equal(h.st.spawns.length, 1)
  assert.deepEqual(h.st.spawns[0].argv, ['pre', 'srv', '--x'])
  assert.equal(h.st.spawns[0].logPath, join(h.stateDir, 'backends', 'big.log'))
  const s = b.status('big')
  assert.equal(s.up, true)
  assert.equal(s.sessions, 1)
  assert.equal(s.startedByStolik, true)
  assert.equal(s.stopping, false)
  assert.equal((h.readState() as { backends: { big: { pid: number } } }).backends.big.pid, h.st.procs[0].pid)
})

it('concurrent acquires share one start', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg())
  const results = await h.drive(Promise.all([b.acquire('big', 'k1'), b.acquire('big', 'k2')]))
  assert.deepEqual(results, [{ ok: true }, { ok: true }])
  assert.equal(h.st.spawns.length, 1)
  assert.equal(b.status('big').sessions, 2)
})

it('a start that exits early is refused with the log tail, for every waiting acquire', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.startMode = 'fail'
  const b = h.open(h.cfg())
  const reason = 'big failed to start: line3\nline4\nline5\nline6\nline7'
  const results = await h.drive(Promise.all([b.acquire('big', 'k1'), b.acquire('big', 'k2')]))
  assert.deepEqual(results, [
    { ok: false, reason },
    { ok: false, reason },
  ])
  assert.equal(h.st.spawns.length, 1)
  assert.equal(b.status('big').sessions, 0)
  assert.equal(b.status('big').startedByStolik, false)
})

it('a start that never answers is refused and its group gets SIGTERM', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.startMode = 'hang'
  const b = h.open(h.cfg())
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: false, reason: 'big did not answer within 10s.' })
  const pid = h.st.procs[0].pid
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']])
  assert.equal(b.status('big').sessions, 0)
})

it('a start that ignores SIGTERM gets SIGKILL 15 s after the SIGTERM', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.startMode = 'hang'
  h.st.ignoreTerm = true
  const b = h.open(h.cfg())
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: false, reason: 'big did not answer within 10s.' })
  const pid = h.st.procs[0].pid
  assert.equal(h.st.kills.length, 1)
  const termAt = h.st.kills[0].at
  await h.advance(termAt + 14000 - h.st.t)
  assert.equal(h.st.kills.length, 1, 'no SIGKILL before 15 s')
  await h.advance(1000)
  assert.deepEqual(sigs(h), [
    [-pid, 'SIGTERM'],
    [-pid, 'SIGKILL'],
  ])
  assert.equal(h.st.kills[1].at - termAt, 15000)
})

it('a spawn that throws is refused with the log text', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.startMode = 'throw'
  const b = h.open(h.cfg())
  assert.deepEqual(await b.acquire('big', 'k1'), { ok: false, reason: 'big failed to start: boom' })
  assert.equal(b.status('big').sessions, 0)
})

it('an unknown backend name is refused', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg())
  assert.deepEqual(await b.acquire('nope', 'k1'), { ok: false, reason: 'nope is not a configured backend.' })
})

it('the last release starts the grace timer, and the stop comes by signal at exactly graceMinutes', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  const pid = h.st.procs[0].pid
  b.release('big', 'k1')
  const releasedAt = h.st.t
  await h.advance(59_000)
  assert.equal(h.st.kills.length, 0, 'no stop before the grace ends')
  await h.advance(1_000)
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']])
  assert.equal(h.st.kills[0].at - releasedAt, 60_000)
  assert.equal(b.status('big').startedByStolik, false)
  assert.equal(b.status('big').stopping, false)
})

it('an acquire during the grace cancels the stop', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  b.release('big', 'k1')
  await h.advance(30_000)
  assert.deepEqual(await b.acquire('big', 'k2'), { ok: true })
  await h.advance(300_000)
  assert.equal(h.st.kills.length, 0)
  assert.equal(b.status('big').startedByStolik, true)
  assert.equal(b.status('big').sessions, 1)
})

it('a backend stolik did not start is never stopped', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const b = h.open(h.cfg())
  assert.deepEqual(await b.acquire('big', 'k1'), { ok: true })
  b.release('big', 'k1')
  await h.advance(600_000)
  assert.equal(h.st.spawns.length, 0)
  assert.equal(h.st.kills.length, 0)
  assert.equal(b.status('big').startedByStolik, false)
})

it('the stop runs the stop argv and sends no signal', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.stopArgv = ['stopctl', 'big']
  const b = h.open(h.cfg({ stop: ['stopctl', 'big'], graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  b.release('big', 'k1')
  await h.advance(60_000)
  assert.equal(h.st.spawns.length, 2)
  assert.deepEqual(h.st.spawns[1].argv, ['stopctl', 'big'])
  assert.equal(h.st.kills.length, 0)
  assert.equal(b.status('big').startedByStolik, false)
  assert.equal(b.status('big').stopping, false)
})

it('a release with sessions left does not arm the stop', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  assert.deepEqual(await b.acquire('big', 'k2'), { ok: true })
  b.release('big', 'k1')
  await h.advance(300_000)
  assert.equal(h.st.kills.length, 0)
  assert.equal(b.status('big').startedByStolik, true)
  assert.equal(b.status('big').sessions, 1)
})

it('health() makes a fresh GET and updates the status', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const b = h.open(h.cfg())
  assert.equal(b.status('big').up, undefined)
  assert.equal(await b.health('big'), true)
  assert.equal(b.status('big').up, true)
  h.st.up = false
  assert.equal(await b.health('big'), false)
  assert.equal(b.status('big').up, false)
})

it('restore re-adopts a live, healthy process and arms a grace timer when no session holds it', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const pid = h.addLive()
  h.writeState({ big: { pid, startedAt: `start-${pid}` } })
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await b.restore()
  assert.equal(b.status('big').startedByStolik, true)
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']], 'the grace after a restore stops an unused backend')
})

it('restore with a restored hold does not stop the backend before the claim window ends', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const pid = h.addLive()
  // A restored hold: the session that ran before the restart has not registered yet.
  h.writeState({ version: 2, backends: { big: { pid, startedAt: `start-${pid}` } }, holds: { tok1: { backend: 'big', profile: '' } } })
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await b.restore()
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [], 'no signal while the restored hold is inside its claim window')
  await h.advance(4 * 60_000)
  assert.deepEqual(sigs(h), [], 'the claim window ends at 5 minutes; the grace then runs for 1 more')
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']], 'the grace starts once the claim window ends')
})

it('restore drops a dead pid and rewrites state.json', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  h.writeState({ big: { pid: 40999, startedAt: 'start-40999' } })
  const b = h.open(h.cfg())
  await b.restore()
  assert.equal(b.status('big').startedByStolik, false)
  assert.deepEqual(h.readState(), { version: 2, backends: {}, holds: {} })
  assert.ok(h.st.logs.some(l => l.includes('pid 40999 is gone')))
})

it('restore keeps a live pid whose health does not answer yet, and signals nothing at restore', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = false
  const pid = h.addLive()
  h.writeState({ big: { pid, startedAt: `start-${pid}` } })
  const b = h.open(h.cfg())
  await b.restore()
  assert.equal(b.status('big').startedByStolik, true, 'stolik started it, so it still owns it')
  assert.deepEqual((h.readState() as { backends: Record<string, { pid: number }> }).backends.big?.pid, pid)
  assert.equal(h.st.kills.length, 0)
  assert.ok(h.st.logs.some(l => l.includes('not answering yet')))
})

it('a held key is saved with its backend and profile, restored as a session, and dropped 5 minutes after restore if unclaimed', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await b.restore()
  assert.deepEqual(await h.drive(b.acquire('big', 'tok1', 'bigp')), { ok: true })
  assert.deepEqual((h.readState() as { holds: unknown }).holds, { tok1: { backend: 'big', profile: 'bigp' } })
  // A restart: the hold is back as a session, and the backend's pid is re-adopted.
  const pid = h.addLive()
  h.writeState({ version: 2, backends: { big: { pid, startedAt: `start-${pid}` } }, holds: { tok1: { backend: 'big', profile: 'bigp' } } })
  const b2 = h.open(h.cfg({ graceMinutes: 1 }))
  await b2.restore()
  assert.equal(b2.status('big').sessions, 1)
  await h.advance(4 * 60_000)
  assert.equal(b2.status('big').sessions, 1, 'still held before the 5 minutes pass')
  assert.deepEqual(sigs(h), [])
  await h.advance(60_000)
  assert.equal(b2.status('big').sessions, 0, 'the unclaimed hold is dropped')
  assert.equal(b2.status('big').graceEndsAt !== null, true, 'the grace timer is armed after the drop')
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']])
})

it('a claimed restored key stays a session until it is released', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const pid = h.addLive()
  h.writeState({ version: 2, backends: { big: { pid, startedAt: `start-${pid}` } }, holds: { tok1: { backend: 'big', profile: 'bigp' } } })
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await b.restore()
  assert.deepEqual(b.claimRestored('tok1'), { backend: 'big', profile: 'bigp' })
  assert.equal(b.claimRestored('tok1'), null, 'a key is claimed once')
  await h.advance(10 * 60_000)
  assert.equal(b.status('big').sessions, 1, 'the claimed session is not dropped by the timer')
  b.release('big', 'tok1')
  assert.equal(b.status('big').sessions, 0)
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [[-pid, 'SIGTERM']])
  assert.deepEqual((h.readState() as { holds: unknown }).holds, {})
})

it('an unreadable resource mode is treated as desk and refuses a desk-refused backend', async t => {
  const h = await harness({ modeThrows: true })
  t.after(() => h.close())
  const b = h.open(h.cfg({ desk: 'refuse' }))
  assert.deepEqual(await b.acquire('big', 'k1'), { ok: false, reason: 'big is off and the PC is in desk mode.' })
  assert.equal(h.st.spawns.length, 0)
})

// Review regressions (research/stolik-profiles-review-fable.md). H2 may already pass before the fix: the crash runs the
// exit handler, which cancels the grace; the assertions state the fixed behaviour anyway.

it('H2: a grace timer left by an earlier release does not kill a backend that a later acquire started', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  const p1 = h.st.procs[0].pid
  b.release('big', 'k1')
  h.crash(p1)
  await h.advance(10_000)
  assert.deepEqual(await h.drive(b.acquire('big', 'k2')), { ok: true })
  assert.equal(h.st.spawns.length, 2)
  await h.advance(60_000)
  assert.deepEqual(sigs(h), [], 'the old grace timer must not signal the new process')
})

it('H3a: a live pid whose start time changed is not adopted and is not signalled', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const pid = h.addLive()
  h.writeState({ big: { pid, startedAt: 'start-OLD' } })
  const b = h.open(h.cfg())
  await b.restore()
  assert.equal(b.status('big').startedByStolik, false)
  assert.ok(h.st.logs.some(l => l.includes('start time changed')))
  assert.deepEqual(h.readState(), { version: 2, backends: {}, holds: {} })
  assert.equal(h.st.calls.length, 0)
})

it('H3b: state entries with a bad pid or a missing start time are dropped before any kill probe', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.up = true
  const live = h.addLive()
  const entries: unknown[] = [
    { pid: 0, startedAt: 'start-X' },
    { pid: 1, startedAt: 'start-X' },
    { pid: -7, startedAt: 'start-X' },
    { pid: 1.5, startedAt: 'start-X' },
    { pid: '12', startedAt: 'start-X' },
    { pid: live, startedAt: null },
  ]
  for (const entry of entries) {
    h.writeState({ big: entry })
    const b = h.open(h.cfg())
    await b.restore()
    assert.equal(b.status('big').startedByStolik, false)
    assert.deepEqual(h.readState(), { version: 2, backends: {}, holds: {} })
  }
  assert.equal(h.st.calls.length, 0, 'no kill or signal-0 probe for a bad entry')
  assert.equal(h.st.logs.filter(l => l.includes('dropped a bad state entry')).length, 6)
})

it('M2a: an acquire that finds a running process which is not answering yet joins it without a second spawn', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg())
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: true })
  h.st.up = false
  const second = b.acquire('big', 'k2')
  await h.settle()
  h.st.up = true
  assert.deepEqual(await h.drive(second), { ok: true })
  assert.equal(h.st.spawns.length, 1, 'no second spawn')
  assert.equal(b.status('big').sessions, 2)
})

it('M2b: a running process that never answers is refused, not killed, and not spawned again', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ startTimeoutSec: 10 }))
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: true })
  b.release('big', 'k1')
  h.st.up = false
  assert.deepEqual(await h.drive(b.acquire('big', 'k2')), {
    ok: false,
    reason: 'big is running but not answering.',
  })
  assert.equal(h.st.spawns.length, 1)
  assert.equal(h.st.kills.length, 0)
})

it('M3: a health probe that resolves after a stop does not report a backend that the stop already took down', async t => {
  const h = await harness()
  t.after(() => h.close())
  const b = h.open(h.cfg({ graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  const p1 = h.st.procs[0].pid
  let open!: () => void
  h.st.gate = new Promise<void>(resolve => (open = resolve))
  const p2 = b.acquire('big', 'k2')
  await h.settle()
  b.release('big', 'k1')
  await h.advance(60_000)
  open()
  assert.deepEqual(await h.drive(p2), { ok: true })
  assert.equal(h.st.spawns.length, 2)
  assert.deepEqual(sigs(h), [[-p1, 'SIGTERM']])
})

it('M10a: the stop takes down the whole group, including a child that ignores SIGTERM', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.orphan = true
  const b = h.open(h.cfg())
  await h.drive(b.acquire('big', 'k1'))
  const pid = h.st.procs[0].pid
  b.release('big', 'k1')
  assert.deepEqual(await h.drive(b.stopNow('big')), { ok: true })
  assert.deepEqual(sigs(h), [
    [-pid, 'SIGTERM'],
    [-pid, 'SIGKILL'],
  ])
  const child = h.st.procs.find(p => p.kind === 'child')
  assert.ok(child)
  assert.equal(child.alive, false)
})

it('M10b: a stop argv that leaves the process running is followed by TERM and then KILL on the group', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.ignoreTerm = true
  h.st.stopArgv = ['stopctl', 'big']
  h.st.stopKills = false
  const b = h.open(h.cfg({ stop: ['stopctl', 'big'], graceMinutes: 1 }))
  await h.drive(b.acquire('big', 'k1'))
  const pid = h.st.procs[0].pid
  b.release('big', 'k1')
  await h.advance(60_000)
  await h.advance(30_000)
  assert.deepEqual(sigs(h), [
    [-pid, 'SIGTERM'],
    [-pid, 'SIGKILL'],
  ])
})

it('M10c: a start that times out and ignores SIGTERM is killed before a retry spawns again', async t => {
  const h = await harness()
  t.after(() => h.close())
  h.st.ignoreTerm = true
  h.st.startMode = 'hang'
  const b = h.open(h.cfg())
  assert.deepEqual(await h.drive(b.acquire('big', 'k1')), { ok: false, reason: 'big did not answer within 10s.' })
  const p1 = h.st.procs[0].pid
  h.st.startMode = 'healthy'
  assert.deepEqual(await h.drive(b.acquire('big', 'k2')), { ok: true })
  assert.equal(h.st.spawns.length, 2)
  assert.equal(h.st.spawns[1].aliveAtSpawn, 0, 'the first group was dead before the retry spawned')
  assert.deepEqual(sigs(h), [
    [-p1, 'SIGTERM'],
    [-p1, 'SIGKILL'],
  ])
})

it('a failed start quotes only the end of a large log, not the whole file', async t => {
  const h = await harness()
  t.after(() => h.close())
  const logPath = join(h.stateDir, 'backends', 'big.log')
  mkdirSync(join(h.stateDir, 'backends'), { recursive: true })
  writeFileSync(logPath, 'EARLY\n' + 'filler\n'.repeat(300000))
  h.st.startMode = 'throw'
  const b = h.open(h.cfg())
  const r = await b.acquire('big', 'k1')
  assert.equal(r.ok, false)
  const reason = (r as { reason: string }).reason
  assert.ok(reason.length < 4200, `reason is ${reason.length} chars`)
  assert.ok(reason.endsWith('boom'))
  assert.ok(!reason.includes('EARLY'))
})

it('nodeSpawn cuts a log over 1 MB to nothing at start and keeps a smaller one', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, '.tmp-nodespawn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const big = join(dir, 'big.log')
  writeFileSync(big, 'x'.repeat(1024 * 1024 + 1))
  const h1 = nodeSpawn([process.execPath, '-e', ''], { logPath: big })
  assert.equal(statSync(big).size, 0)
  await new Promise<void>(resolve => h1.onExit(() => resolve()))
  const small = join(dir, 'small.log')
  writeFileSync(small, 'y'.repeat(1000))
  const h2 = nodeSpawn([process.execPath, '-e', ''], { logPath: small })
  assert.equal(statSync(small).size, 1000)
  await new Promise<void>(resolve => h2.onExit(() => resolve()))
})
