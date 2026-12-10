// The pi backend (stage 6a2): one pi host per session in its own tmux session (`pi-<project>`). The host gets its whole spec in
// STOLIK_PI_SPEC; killing a session signals the host first (when its pid is known) and then ends the tmux session. A fake tmux
// runner records the commands and fake signal/alive seams stand in for the processes. No real tmux, pi or network.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ISOLATED_ROOT } from './helpers/isolate.ts'
import type { StartSpec } from '../src/ports.ts'
import { resolveProfiles } from '../src/brain/profiles.ts'
import { PI_HOST_PATH, PiBackend } from '../src/adapters/agent/pi.ts'
import type { Run, ServerLauncher, TmuxRun } from '../src/adapters/tmux.ts'
import type { SessionKey } from '../src/brain/sessions.ts'
import { configureLog } from '../src/router/log.ts'

const SOCK = '/run/user/1000/stolik-test.sock'
const TOKEN = 'token-pi-1'
const KEY = 'key-pi-1' as unknown as SessionKey

configureLog({ level: 'error', file: false, sink: () => {} })

// Records every tmux command; has-session reports no session, display-message a pid, the rest succeed.
function fakeTmux(order: string[] = [], onCall: (args: string[]) => void = () => {}): { calls: Array<{ args: string[] }>; run: TmuxRun } {
  const calls: Array<{ args: string[] }> = []
  const run: TmuxRun = async (_cmd, args) => {
    calls.push({ args: [...args] })
    order.push(args[0])
    onCall(args)
    const ok = (stdout = ''): Run => ({ code: 0, stdout, stderr: '' })
    if (args[0] === 'has-session') return { code: 1, stdout: '', stderr: "can't find session" }
    if (args[0] === 'display-message') return ok('4242\n')
    return ok()
  }
  return { calls, run }
}

const plainLauncher: ServerLauncher = async (tmuxArgs) => ({ file: 'tmux', args: tmuxArgs })

// The `-e NAME=VALUE` pairs of a tmux argv.
function envPairs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-e') continue
    const pair = args[i + 1]
    const eq = pair.indexOf('=')
    out[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  return out
}

const PI_PROFILE = resolveProfiles({
  defaultAgent: 'claude',
  profiles: {
    pi: { engine: 'pi', model: 'qwen coder 7b', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } },
  },
}).profiles.get('pi')!

function specOf(project: string, dir: string, readOnly = false, token = TOKEN): StartSpec {
  return { project, dir, profile: PI_PROFILE, readOnly, spawnToken: token }
}

function setup(opts: { stateDir?: string; order?: string[]; signals?: Array<[number, string]>; alive?: Set<number>; ignoreTerm?: boolean; stopWaitMs?: number; now?: () => number; onCall?: (args: string[]) => void } = {}) {
  const tmux = fakeTmux(opts.order, opts.onCall)
  const stateDir = opts.stateDir ?? mkdtempSync(join(ISOLATED_ROOT, 'pi-state-'))
  const alive = opts.alive ?? new Set<number>()
  const backend = new PiBackend({
    stateDir,
    socketPath: SOCK,
    tmux: tmux.run,
    launcher: plainLauncher,
    signal: (pid, sig) => {
      opts.signals?.push([pid, sig])
      opts.order?.push('signal')
      if (sig === 'SIGTERM' && !opts.ignoreTerm) alive.delete(pid)
      return true
    },
    alive: (pid) => alive.has(pid),
    sleep: async () => {},
    stopWaitMs: opts.stopWaitMs ?? 10_000,
    now: opts.now ?? (() => 0),
  })
  return { backend, tmux, stateDir, alive }
}

// The spec the host gets, parsed from the new-session env.
function specFrom(calls: Array<{ args: string[] }>): any {
  const ns = calls.find((c) => c.args[0] === 'new-session')!
  return JSON.parse(envPairs(ns.args).STOLIK_PI_SPEC)
}

test('startSession runs the pi host in tmux as pi-<project> with its spec in STOLIK_PI_SPEC', async () => {
  const { backend, tmux, stateDir } = setup()
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  assert.equal(name, 'pi-stolik')
  const ns = tmux.calls.find((c) => c.args[0] === 'new-session')!
  assert.deepEqual(ns.args.slice(0, 6), ['new-session', '-d', '-s', 'pi-stolik', '-c', '/home/u/stolik'])
  assert.ok(ns.args.includes(PI_HOST_PATH), 'the host script is the command')
  assert.match(PI_HOST_PATH, /dist\/adapters\/agent\/pi-host\.js$/)
  assert.equal(envPairs(ns.args).STOLIK_SOCKET, SOCK)
  const spec = specFrom(tmux.calls)
  assert.equal(spec.cwd, '/home/u/stolik')
  assert.equal(spec.stateFile, join(stateDir, 'pi', 'stolik-token-pi.sqlite'))
  assert.equal(spec.model, 'qwen coder 7b', 'a model with spaces is kept whole')
  assert.equal(spec.readOnly, false)
  assert.deepEqual(spec.pi, { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null })
  assert.ok(spec.instructions.length > 0, 'the skill body is the instructions')
  assert.ok(!spec.instructions.startsWith('---'), 'the frontmatter is stripped')
})

test('startSession passes readOnly through and creates the per-session state folder', async () => {
  const { backend, tmux, stateDir } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik', true))
  assert.equal(specFrom(tmux.calls).readOnly, true)
  assert.ok(existsSync(join(stateDir, 'pi')), 'the state folder is made')
})

test('startSession refuses a profile without a model or without a pi block', async () => {
  const { backend, tmux } = setup()
  const noModel = { ...PI_PROFILE, model: null }
  await assert.rejects(backend.startSession({ ...specOf('a', '/x'), profile: noModel }), /has no model/)
  const noPi = { ...PI_PROFILE, pi: null }
  await assert.rejects(backend.startSession({ ...specOf('a', '/x'), profile: noPi }), /has no pi block/)
  assert.equal(tmux.calls.some((c) => c.args[0] === 'new-session'), false, 'nothing is started')
})

test('killSession signals the host first and ends the tmux session after it exits', async () => {
  const order: string[] = []
  const signals: Array<[number, string]> = []
  const alive = new Set<number>([777])
  const { backend, tmux } = setup({ order, signals, alive })
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  backend.notePid(KEY, 777)
  await backend.killSession(name)
  assert.deepEqual(signals, [[777, 'SIGTERM']])
  assert.ok(order.indexOf('signal') < order.indexOf('kill-session'), 'the host is signalled before the tmux session is killed')
  assert.ok(tmux.calls.some((c) => c.args[0] === 'kill-session'), 'the tmux session is ended')
  assert.equal(backend.ownsTmux(name), false, 'the record is forgotten')
})

test('killSession with an unknown host pid skips the signal and still ends the tmux session', async () => {
  const signals: Array<[number, string]> = []
  const { backend, tmux } = setup({ signals })
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  await backend.killSession(name)
  assert.deepEqual(signals, [])
  assert.ok(tmux.calls.some((c) => c.args[0] === 'kill-session'))
})

test('killSession gives up waiting after the stop limit and still ends the tmux session', async () => {
  const signals: Array<[number, string]> = []
  const alive = new Set<number>([888])
  // The host ignores SIGTERM and never exits; the clock moves 600 ms per read, so the 1 s limit is reached.
  let t = 0
  const { backend, tmux } = setup({ signals, alive, ignoreTerm: true, stopWaitMs: 1000, now: () => (t += 600) })
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  backend.notePid(KEY, 888)
  await backend.killSession(name)
  assert.deepEqual(signals, [[888, 'SIGTERM']])
  assert.ok(tmux.calls.some((c) => c.args[0] === 'kill-session'))
})

test('activity is null until a turn is reported, then follows busy and the time of the change', async () => {
  const { backend } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  assert.equal(backend.activity(KEY), null)
  backend.noteTurn(KEY, true, 1000)
  assert.deepEqual(backend.activity(KEY), { busy: true, lastActiveAt: 1000 })
  backend.noteTurn(KEY, false, 2000)
  assert.deepEqual(backend.activity(KEY), { busy: false, lastActiveAt: 2000 })
})

// The state file of a state id, as the backend names it.
function stateFileOf(stateDir: string, id: string): string {
  return join(stateDir, 'pi', `${id}.sqlite`)
}

// A fake socket: the backend only compares it by identity and sends to it.
function fakeConn(): any {
  return { send: () => {} }
}

test('startSession with a resumeId reuses its state file and tells the host to resume', async () => {
  const { backend, tmux, stateDir } = setup()
  mkdirSync(join(stateDir, 'pi'), { recursive: true })
  writeFileSync(stateFileOf(stateDir, 'stolik-old'), '')
  await backend.startSession({ ...specOf('stolik', '/home/u/stolik'), resumeId: 'stolik-old' })
  const spec = specFrom(tmux.calls)
  assert.equal(spec.stateFile, stateFileOf(stateDir, 'stolik-old'))
  assert.equal(spec.resume, true)
})

test('startSession with a resumeId refuses when that state file is missing', async () => {
  const { backend, tmux, stateDir } = setup()
  mkdirSync(join(stateDir, 'pi'), { recursive: true })
  await assert.rejects(backend.startSession({ ...specOf('stolik', '/home/u/stolik'), resumeId: 'stolik-gone' }), /no pi state for stolik-gone/)
  assert.equal(tmux.calls.some((c) => c.args[0] === 'new-session'), false, 'nothing is started')
})

test('a fresh startSession is not a resume and gets a new state id', async () => {
  const { backend, tmux, stateDir } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik'))
  const spec = specFrom(tmux.calls)
  assert.equal(spec.resume, false)
  assert.equal(spec.stateFile, stateFileOf(stateDir, 'stolik-token-pi'))
})

test('startSession writes the sidecar {project, dir, profile} next to the state file', async () => {
  const { backend, stateDir } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik'))
  const sidecar = JSON.parse(readFileSync(join(stateDir, 'pi', 'stolik-token-pi.json'), 'utf8'))
  assert.deepEqual(sidecar, { project: 'stolik', dir: '/home/u/stolik', profile: 'pi', readOnly: false, token: TOKEN, name: 'pi-stolik' })
})

test('crashed is null while the session is connected', async () => {
  const { backend } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  backend.attachSession(KEY, fakeConn())
  assert.equal(backend.crashed(KEY), null)
})

test('crashed is null after killSession, which marks the session as closing', async () => {
  const { backend } = setup()
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  const conn = fakeConn()
  backend.attachSession(KEY, conn)
  await backend.killSession(name)
  assert.equal(backend.crashed(KEY), null)
})

test('crashed reports the session after the host disconnected without killSession', async () => {
  const { backend, stateDir } = setup()
  await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  const conn = fakeConn()
  backend.attachSession(KEY, conn)
  assert.equal(backend.detachSession(conn), KEY)
  assert.deepEqual(backend.crashed(KEY), {
    project: 'stolik',
    dir: '/home/u/stolik',
    profile: 'pi',
    stateId: 'stolik-token-pi',
    path: stateFileOf(stateDir, 'stolik-token-pi'),
    readOnly: false,
  })
})

test('listTranscripts lists state files newest first with title, cwd and profile from the sidecars', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-list-'))
  try {
    const dir = join(stateDir, 'pi')
    mkdirSync(dir, { recursive: true })
    const sidecar = (id: string, meta: unknown) => writeFileSync(join(dir, `${id}.json`), typeof meta === 'string' ? meta : JSON.stringify(meta))
    for (const id of ['a', 'b', 'c', 'd', 'e']) writeFileSync(join(dir, `${id}.sqlite`), '')
    sidecar('a', { project: 'alpha', dir: '/home/u/alpha', profile: 'pi' })
    sidecar('b', { project: 'beta', dir: '/home/u/beta', profile: 'pi-big' })
    sidecar('d', '{not json')
    sidecar('e', { project: 'no-dir', profile: 'pi' })
    // c has no sidecar at all.
    utimesSync(join(dir, 'a.sqlite'), 1000, 1000)
    utimesSync(join(dir, 'b.sqlite'), 2000, 2000)
    const { backend } = setup({ stateDir })
    const list = await backend.listTranscripts()
    assert.deepEqual(
      list.map((t) => ({ id: t.id, title: t.title, cwd: t.cwd, profile: t.profile, path: t.path })),
      [
        { id: 'b', title: 'beta', cwd: '/home/u/beta', profile: 'pi-big', path: join(dir, 'b.sqlite') },
        { id: 'a', title: 'alpha', cwd: '/home/u/alpha', profile: 'pi', path: join(dir, 'a.sqlite') },
      ],
    )
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('listTranscripts is empty when no pi state folder exists', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-none-'))
  try {
    const { backend } = setup({ stateDir })
    assert.deepEqual(await backend.listTranscripts(), [])
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('readOnly round-trips through the sidecar, crashed and listTranscripts; a sidecar without it is read-only', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-ro-'))
  try {
    const { backend } = setup({ stateDir })
    await backend.startSession(specOf('stolik', '/home/u/stolik', true))
    const sidecar = JSON.parse(readFileSync(join(stateDir, 'pi', 'stolik-token-pi.json'), 'utf8'))
    assert.equal(sidecar.readOnly, true)
    backend.bindToken(KEY, TOKEN)
    const conn = fakeConn()
    backend.attachSession(KEY, conn)
    backend.detachSession(conn)
    assert.equal(backend.crashed(KEY)?.readOnly, true)
    // The host creates the state file; listTranscripts lists only existing ones.
    writeFileSync(join(stateDir, 'pi', 'stolik-token-pi.sqlite'), '')
    const listed = await backend.listTranscripts()
    assert.equal(listed.find((t) => t.id === 'stolik-token-pi')?.readOnly, true)
    writeFileSync(join(stateDir, 'pi', 'stolik-old.sqlite'), '')
    writeFileSync(join(stateDir, 'pi', 'stolik-old.json'), JSON.stringify({ project: 'stolik', dir: '/home/u/stolik', profile: 'pi' }))
    const old = (await backend.listTranscripts()).find((t) => t.id === 'stolik-old')
    assert.equal(old?.readOnly, true, 'a sidecar without readOnly resumes read-only')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('after a resume the newest host record wins: /close signals the new pid, not the crashed one', async () => {
  const signals: Array<[number, string]> = []
  const alive = new Set<number>()
  const { backend, stateDir } = setup({ signals, alive })
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  backend.bindToken(KEY, TOKEN)
  backend.notePid(KEY, 111)
  alive.add(111)
  // The host crashed (no close, not connected); the resume starts a new host on the same state id.
  const KEY2 = 'key-pi-2' as unknown as SessionKey
  writeFileSync(stateFileOf(stateDir, 'stolik-token-pi'), '')
  const resumed = await backend.startSession({ ...specOf('stolik', '/home/u/stolik', true, 'token-pi-2'), resumeId: 'stolik-token-pi' })
  assert.equal(resumed, name, 'same tmux name')
  backend.bindToken(KEY2, 'token-pi-2')
  backend.notePid(KEY2, 222)
  alive.add(222)
  await backend.killSession(name)
  assert.deepEqual(signals, [[222, 'SIGTERM']], 'only the new host is signalled')
  assert.equal(backend.crashed(KEY2), null, 'the new host is closing, so no crash')
})

test('the state id of a project name with a space or non-ASCII letters is a valid file name', async () => {
  const a = setup()
  await a.backend.startSession(specOf('my app', '/home/u/my-app'))
  assert.equal(specFrom(a.tmux.calls).stateFile, join(a.stateDir, 'pi', 'my_app-token-pi.sqlite'))
  const b = setup()
  await b.backend.startSession(specOf('проект', '/home/u/proekt'))
  const spec = specFrom(b.tmux.calls)
  assert.match(spec.stateFile, /\/_{6}-token-pi\.sqlite$/, 'each non-ASCII letter is one underscore')
  assert.ok(existsSync(join(b.stateDir, 'pi', '______-token-pi.json')))
})

test('the record exists while the tmux start is pending: a bind and a pid made then are kept, and killSession signals them', async () => {
  const signals: Array<[number, string]> = []
  const alive = new Set<number>([777])
  let pendingRecord = false
  let backend!: PiBackend
  const s = setup({
    signals,
    alive,
    onCall: (args) => {
      if (args[0] !== 'new-session') return
      pendingRecord = (backend as unknown as { records: Map<string, unknown> }).records.has(TOKEN)
      backend.bindToken(KEY, TOKEN)
      backend.notePid(KEY, 777)
    },
  })
  backend = s.backend
  const name = await backend.startSession(specOf('stolik', '/home/u/stolik'))
  assert.equal(pendingRecord, true, 'the record is stored before the tmux start')
  assert.equal(backend.ownsTmux(name), true)
  await backend.killSession(name)
  assert.deepEqual(signals, [[777, 'SIGTERM']], 'the pid noted during the start reached the record')
})

test('a tmux start that throws leaves no record behind', async () => {
  const s = setup({
    onCall: (args) => {
      if (args[0] === 'new-session') throw new Error('tmux refused')
    },
  })
  await assert.rejects(s.backend.startSession(specOf('stolik', '/home/u/stolik')), /tmux refused/)
  assert.equal((s.backend as unknown as { records: Map<string, unknown> }).records.size, 0)
  assert.equal(s.backend.ownsTmux('pi-stolik'), false)
})

// A tmux runner whose has-session answers from the set of live session names (the target is the last argument, `=<name>`).
function liveTmux(live: Set<string>): TmuxRun {
  const base = fakeTmux()
  return async (cmd, args) => {
    if (args[0] === 'has-session') return { code: live.has(args[args.length - 1].replace(/^=/, '')) ? 0 : 1, stdout: '', stderr: '' }
    return base.run(cmd, args)
  }
}

// A backend on a state folder, as a router run builds it after a (re)start.
function backendOn(stateDir: string, tmux: TmuxRun, signals: Array<[number, string]>, alive: Set<number>): PiBackend {
  return new PiBackend({
    stateDir,
    socketPath: SOCK,
    tmux,
    launcher: plainLauncher,
    signal: (pid, sig) => {
      signals.push([pid, sig])
      if (sig === 'SIGTERM') alive.delete(pid)
      return true
    },
    alive: (pid) => alive.has(pid),
    sleep: async () => {},
    stopWaitMs: 10_000,
    now: () => 0,
  })
}

test('a router restart reloads a live pi session: its host binds again, is live, reports turns and crashes, and a kill signals its pid', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-restart-'))
  const live = new Set<string>()
  const before = backendOn(stateDir, liveTmux(live), [], new Set())
  const name = await before.startSession(specOf('stolik', '/home/u/stolik'))
  writeFileSync(stateFileOf(stateDir, 'stolik-token-pi'), '')
  live.add(name)
  const signals: Array<[number, string]> = []
  const alive = new Set<number>([777])
  const after = backendOn(stateDir, liveTmux(live), signals, alive)
  await after.start(null as never)
  after.bindToken(KEY, TOKEN)
  const conn = fakeConn()
  after.attachSession(KEY, conn)
  assert.deepEqual([...after.liveStateIds()], ['stolik-token-pi'], 'the reloaded session is live for /resume')
  assert.equal(after.crashed(KEY), null, 'connected: no crash')
  after.noteTurn(KEY, true, 5)
  assert.deepEqual(after.activity(KEY), { busy: true, lastActiveAt: 5 })
  after.notePid(KEY, 777)
  after.detachSession(conn)
  assert.equal(after.crashed(KEY)?.stateId, 'stolik-token-pi', 'a later crash is reported')
  await after.killSession(name)
  assert.deepEqual(signals, [[777, 'SIGTERM']], 'the pid noted after the restart is signalled')
  const sidecar = JSON.parse(readFileSync(join(stateDir, 'pi', 'stolik-token-pi.json'), 'utf8'))
  assert.equal(sidecar.name, '', 'a killed session no longer names a tmux session')
})

test('a router restart does not reload a pi session whose tmux session is gone: it stays an ended transcript', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-restart-gone-'))
  const before = backendOn(stateDir, liveTmux(new Set()), [], new Set())
  await before.startSession(specOf('stolik', '/home/u/stolik'))
  writeFileSync(stateFileOf(stateDir, 'stolik-token-pi'), '')
  const after = backendOn(stateDir, liveTmux(new Set()), [], new Set())
  await after.start(null as never)
  assert.equal(after.ownsTmux('pi-stolik'), false, 'no record is reloaded')
  assert.equal(after.liveStateIds().size, 0, 'not live')
  assert.deepEqual((await after.listTranscripts()).map((t) => t.id), ['stolik-token-pi'], 'still listed for /resume')
})

test('a host that binds before the restore finishes gets its sidecar record; the restore then keeps that one record', async () => {
  const stateDir = mkdtempSync(join(ISOLATED_ROOT, 'pi-early-bind-'))
  const live = new Set<string>()
  const before = backendOn(stateDir, liveTmux(live), [], new Set())
  const name = await before.startSession(specOf('stolik', '/home/u/stolik'))
  writeFileSync(stateFileOf(stateDir, 'stolik-token-pi'), '')
  live.add(name)
  const signals: Array<[number, string]> = []
  const alive = new Set<number>([777])
  const after = backendOn(stateDir, liveTmux(live), signals, alive)
  after.bindToken(KEY, TOKEN)
  after.attachSession(KEY, fakeConn())
  assert.deepEqual([...after.liveStateIds()], ['stolik-token-pi'], 'bound before start(): live')
  await after.start(null as never)
  assert.deepEqual([...after.liveStateIds()], ['stolik-token-pi'], 'start() keeps the bound record')
  assert.equal((after as any).records.size, 1, 'exactly one record for the token')
  after.notePid(KEY, 777)
  await after.killSession(name)
  assert.deepEqual(signals, [[777, 'SIGTERM']], 'killSession signals once')
})
