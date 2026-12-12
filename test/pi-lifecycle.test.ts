// A pi session's life through the router (stage 6b): a host that dies without a close is reported once with a Resume
// button (or resumed at once when its profile says autoResume), the resume starts the pi backend with the state id, a
// closed session is never reported, /resume lists pi and Claude transcripts together, and a live pi state is not started
// twice. Claude's /resume argv is unchanged. Fakes only.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveProfiles } from '../src/brain/profiles.ts'
import { MINUTE } from '../src/brain/common.ts'
import { RESUME_PENDING_TTL_MS } from '../src/brain/resume.ts'
import { FakeConn, FakeAgent, flush, harness, OWNER, textFrom } from './helpers/fakes.ts'
import type { CrashedSession, StartSpec } from '../src/ports.ts'
import { SPAWN_FLUSH_DELAY_MS, type SessionKey } from '../src/router/state.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import type { Backends } from '../src/router/backends.ts'

const STOLIK = '/home/u/stolik'
const PI_PID = 7373
const SID = '6f1c2b3a-1111-4222-8333-944455556666'
const CLAUDE_PATH = '/home/u/.claude/projects/stolik/6f1c2b3a.jsonl'

const profileBlock = (autoResume: boolean) => ({
  engine: 'pi' as const,
  model: 'qwen',
  pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume },
})
const PROFILES = resolveProfiles({ defaultAgent: 'claude', profiles: { pi: profileBlock(false) } })
const PROFILES_AUTO = resolveProfiles({ defaultAgent: 'claude', profiles: { pi: profileBlock(true) } })

// A pi backend that records each start, binds the spawn token to its session key, and reports a crash for a bound
// session that is not closing. Its live ids are the connected bound sessions.
class PiLifeAgent extends FakeAgent {
  turn: { busy: boolean; lastActiveAt: number } | null = null
  readonly specs: StartSpec[] = []
  private readonly tmux = new Map<string, string>() // spawn token -> tmux name
  private readonly closing = new Set<string>() // spawn tokens closed by a kill
  private readonly tokenOf = new Map<SessionKey, string>()
  // The next start runs read-only (a chat start has no read-only choice in this harness).
  readOnlyNext = false

  noteTurn(_key: unknown, busy: boolean, at: number): void {
    this.turn = { busy, lastActiveAt: at }
  }
  activity(_key: unknown): { busy: boolean; lastActiveAt: number } | null {
    return this.turn
  }

  async startSession(given: StartSpec): Promise<string> {
    const spec = this.readOnlyNext ? { ...given, readOnly: true } : given
    this.readOnlyNext = false
    this.specs.push(spec)
    const name = await super.startSession(spec)
    this.tmux.set(spec.spawnToken, name)
    return name
  }

  bindToken(key: SessionKey, spawnToken: string): void {
    super.bindToken(key, spawnToken)
    this.tokenOf.set(key, spawnToken)
  }

  // The tmux name of a bound session, as the real backend keeps it in its record.
  tmuxOf(key: SessionKey): string | null {
    const token = this.tokenOf.get(key)
    return token === undefined ? null : this.tmux.get(token) ?? null
  }

  async killSession(name: string): Promise<void> {
    for (const [token, n] of this.tmux) if (n === name) this.closing.add(token)
    await super.killSession(name)
  }

  // The state id a start uses: the resume id, or a fresh one from the project and token.
  stateIdOf(spec: StartSpec): string {
    return spec.resumeId ?? `${spec.project}-${spec.spawnToken.slice(0, 8)}`
  }

  statePath(stateId: string): string {
    return `/state/pi/${stateId}.sqlite`
  }

  crashed(key: SessionKey): CrashedSession | null {
    const token = this.tokenOf.get(key)
    if (token === undefined || this.closing.has(token)) return null
    const spec = this.specs.find((s) => s.spawnToken === token)
    if (!spec) return null
    const stateId = this.stateIdOf(spec)
    return { project: spec.project, dir: spec.dir, profile: spec.profile.name, stateId, path: this.statePath(stateId), readOnly: spec.readOnly }
  }

  liveStateIds(): Set<string> {
    const ids = new Set<string>()
    for (const [key, token] of this.tokenOf) {
      const spec = this.specs.find((s) => s.spawnToken === token)
      if (spec && this.isConnected(key) && !this.closing.has(token)) ids.add(this.stateIdOf(spec))
    }
    return ids
  }
}

// A backend pool of one slot per key (a pi profile with a backend): acquire refuses at the cap, release gives a key back.
class CapBackends {
  readonly holds = new Map<string, string>()
  private readonly max: number
  constructor(max: number) {
    this.max = max
  }
  async acquire(name: string, key: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.holds.size >= this.max) return { ok: false, reason: `${name} is full (${this.max} sessions)` }
    this.holds.set(key, name)
    return { ok: true }
  }
  release(_name: string, key: string): void {
    this.holds.delete(key)
  }
  releaseKey(key: string): void {
    this.holds.delete(key)
  }
  claimRestored(): null {
    return null
  }
  status(name: string) {
    return { up: true, sessions: this.holds.size, startedByStolik: false, stopping: false, graceEndsAt: null, name }
  }
  asBackends(): Backends {
    return this as unknown as Backends
  }
}

// Steps the clock in steps of at most five minutes, letting each sweep and message run.
async function run(h: { clock: { advance: (ms: number) => void } }, minutes: number): Promise<void> {
  for (let left = minutes; left > 0; left -= 5) {
    h.clock.advance(Math.min(5, left) * MINUTE)
    await flush()
  }
}

const interrupted = (h: { chat: { sent: Array<{ text: string }> } }) =>
  h.chat.sent.filter((m) => m.text.startsWith('pi run in '))

// A pi session started from chat in STOLIK and registered by its host (the spawn token echoed back).
async function piStarted(profiles = PROFILES, opts: { readOnly?: boolean; backends?: CapBackends } = {}) {
  const pi = new PiLifeAgent()
  pi.readOnlyNext = opts.readOnly ?? false
  const h = harness({ piAgent: pi, profiles, backends: opts.backends?.asBackends() })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('new stolik @pi: hi'))
  await flush()
  const spec = pi.specs[0]
  assert.ok(spec, 'the pi backend started the session')
  const token = pi.spawnTokens[0]
  const conn = new FakeConn()
  pi.receive(conn, { t: 'register', claudePid: null, agent: 'pi', agentPid: PI_PID, cwd: STOLIK, spawnToken: token })
  await flush()
  // The router hands the spawn queue to the session SPAWN_FLUSH_DELAY_MS after the register.
  h.clock.advance(SPAWN_FLUSH_DELAY_MS + 1)
  await flush()
  const stateId = pi.stateIdOf(spec)
  return { ...h, pi, conn, spec, stateId, statePath: pi.statePath(stateId) }
}

// The host dies without a close: its pid is gone and its channel drops.
async function hostDies(h: { platform: { dead: Set<number> }; pi: PiLifeAgent; conn: FakeConn }): Promise<void> {
  h.platform.dead.add(PI_PID)
  h.pi.disconnect(h.conn)
  await flush()
}

test('a pi host that dies without a close is reported once, with a Resume button', async () => {
  const h = await piStarted()
  await hostDies(h)
  await run(h, 1)
  const notices = interrupted(h)
  assert.equal(notices.length, 1, `one notice, got: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(notices[0].text, 'pi run in stolik was interrupted.')
  const button = (notices[0] as { opts?: { rows?: Array<Array<{ data: string }>> } }).opts?.rows?.[0]?.[0]
  assert.match(button?.data ?? '', /^rt:u:[0-9a-f]{8}$/, 'the notice carries the rt:u Resume button')
  await run(h, 10)
  assert.equal(interrupted(h).length, 1, 'a second check does not notify again')
})

test('the Resume button restarts the pi backend with the state id of the crashed run', async () => {
  const h = await piStarted()
  h.platform.files.set(h.statePath, { isFile: true, size: 1 })
  await hostDies(h)
  await run(h, 1)
  const notice = interrupted(h)[0] as { opts?: { rows?: Array<Array<{ data: string }>> } }
  await h.chat.callback({ pressId: 'cbC', data: notice.opts?.rows?.[0]?.[0]?.data ?? '', message: tgMsg(1), from: OWNER })
  await flush()
  assert.equal(h.pi.specs.length, 2, 'a second pi start')
  assert.equal(h.pi.specs[1].resumeId, h.stateId, 'resumed with the crashed state id')
  assert.equal(h.pi.specs[1].profile.engine, 'pi')
  assert.equal(h.agent.startedSessions.length, 0, 'claude did not start anything')
})

test('a Resume tap after the pending entry expired answers that it expired and starts nothing', async () => {
  const h = await piStarted()
  await hostDies(h)
  await run(h, 1)
  const notice = interrupted(h)[0] as { opts?: { rows?: Array<Array<{ data: string }>> } }
  await run(h, RESUME_PENDING_TTL_MS / MINUTE + 1)
  await h.chat.callback({ pressId: 'cbE', data: notice.opts?.rows?.[0]?.[0]?.data ?? '', message: tgMsg(1), from: OWNER })
  await flush()
  assert.ok(h.chat.answers.some((a) => a.text === 'expired, send /resume again'), `answers: ${JSON.stringify(h.chat.answers)}`)
  assert.equal(h.pi.specs.length, 1, 'no resume start')
})

test('a profile with autoResume resumes a crashed pi run at once, with no notice', async () => {
  const h = await piStarted(PROFILES_AUTO)
  h.platform.files.set(h.statePath, { isFile: true, size: 1 })
  await hostDies(h)
  await run(h, 1)
  assert.equal(interrupted(h).length, 0, 'no notice')
  assert.equal(h.pi.specs.length, 2, 'the run restarted')
  assert.equal(h.pi.specs[1].resumeId, h.stateId)
})

test('a crashed pi run gives back its backend slot, so autoResume is admitted at a full cap', async () => {
  const profiles = resolveProfiles({
    defaultAgent: 'claude',
    backends: { gpu: { start: null, stop: null, health: null, launchPrefix: [], desk: 'allow', maxSessions: 1, graceMinutes: 5, startTimeoutSec: 60 } },
    profiles: { pi: { engine: 'pi', model: 'qwen', backend: 'gpu', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: true } } },
  })
  const backends = new CapBackends(1)
  const h = await piStarted(profiles, { backends })
  assert.equal(backends.holds.size, 1, 'the first start holds the only slot')
  h.platform.files.set(h.statePath, { isFile: true, size: 1 })
  await hostDies(h)
  await run(h, 1)
  assert.equal(h.chat.sent.filter((x) => x.text.includes('is full')).length, 0, 'the resume is not refused at the cap')
  assert.equal(h.pi.specs.length, 2, 'the run restarted')
  assert.equal(h.pi.specs[1].resumeId, h.stateId)
})

test('a session closed with /close is not reported when its host goes away', async () => {
  const h = await piStarted()
  await h.chat.inbound(textFrom('/close stolik'))
  await flush()
  assert.ok(h.chat.sent.some((x) => x.text.startsWith('Closed on request')), 'the pi session was closed')
  await hostDies(h)
  await run(h, 2)
  assert.equal(interrupted(h).length, 0, 'no crash notice after a close')
  assert.equal(h.pi.specs.length, 1, 'no resume')
})

// A pi host that re-registers after a router restart: the router has no tmux name for the session, the backend's record does.
test('a pi session re-registered after a router restart closes by its tmux name, and is not reported as a crash', async () => {
  const h = await piStarted()
  const [name] = h.router.tmuxBySession.values()
  assert.ok(name, 'the started session has a tmux name')
  h.router.tmuxBySession.clear()
  h.pi.disconnect(h.conn)
  await flush()
  const conn = new FakeConn()
  h.pi.receive(conn, { t: 'register', claudePid: null, agent: 'pi', agentPid: PI_PID, cwd: STOLIK, spawnToken: h.pi.spawnTokens[0] })
  await flush()
  const stopped: string[] = []
  h.router.stopSession = async (n: string) => {
    stopped.push(n)
    return true
  }
  await h.chat.inbound(textFrom('/close stolik'))
  await flush()
  assert.deepEqual(stopped, [name], 'the session is stopped by its tmux name')
  h.pi.disconnect(conn)
  await flush()
  await run(h, 1)
  assert.equal(interrupted(h).length, 0, 'no crash notice after a close')
  assert.equal(h.pi.specs.length, 1, 'no resume')
})

// The default profile is pi, but this router does not run pi: a start with no named profile is claude, as an auto-start is.
test('a /to start with no named profile uses the same profile as an auto-start, not the raw default', async () => {
  const profiles = resolveProfiles({ defaultAgent: 'claude', defaultProfile: 'pi', profiles: { pi: profileBlock(false) } })
  const h = harness({ profiles })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('/to stolik hello'))
  await flush()
  assert.equal(h.chat.texts().some((t) => t.includes('not available yet')), false, `got: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(h.agent.startedSessions.length, 1, 'claude started')
})

test('/resume lists pi and Claude transcripts together, and a pi row resumes the pi backend', async () => {
  const pi = new PiLifeAgent()
  const h = harness({ piAgent: pi, profiles: PROFILES })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.platform.files.set(CLAUDE_PATH, { isFile: true, size: 1 })
  h.platform.files.set('/state/pi/stolik-old1.sqlite', { isFile: true, size: 1 })
  h.agent.transcripts = [{ id: SID, path: CLAUDE_PATH, cwd: STOLIK, title: 'Claude task', mtime: 1_000, entrypoint: 'cli' }]
  pi.transcripts = [{ id: 'stolik-old1', path: '/state/pi/stolik-old1.sqlite', cwd: STOLIK, title: 'Pi task', mtime: 2_000, entrypoint: 'pi', profile: 'pi' }]
  await h.chat.inbound(textFrom('/resume'))
  await flush()
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  const rows = (list.opts?.rows ?? []) as Array<Array<{ text: string; data: string }>>
  assert.equal(rows.length, 2, 'both transcripts are listed')
  const piRow = rows.find((r) => r[0].text.includes('Pi task'))
  assert.ok(piRow, 'the pi row is listed')
  await h.chat.callback({ pressId: 'cbP', data: piRow[0].data, message: list.id, from: OWNER })
  await flush()
  assert.equal(pi.specs.length, 1, 'the pi backend started')
  assert.equal(pi.specs[0].resumeId, 'stolik-old1')
  assert.equal(h.agent.startedSessions.length, 0, 'claude did not start')
})

test('a /resume tap on a live pi state says it is already running and starts nothing', async () => {
  const h = await piStarted()
  h.platform.files.set(h.statePath, { isFile: true, size: 1 })
  h.pi.transcripts = [{ id: h.stateId, path: h.statePath, cwd: STOLIK, title: 'Stolik pi', mtime: 2_000, entrypoint: 'pi', profile: 'pi' }]
  await h.chat.inbound(textFrom('/resume'))
  await flush()
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  const data = String((list.opts?.rows as Array<Array<{ data: string }>>)[0][0].data)
  await h.chat.callback({ pressId: 'cbL', data, message: list.id, from: OWNER })
  await flush()
  assert.ok(h.chat.texts().includes('Stolik pi is already running.'), `got: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(h.pi.specs.length, 1, 'no second start')
})

test('a Claude /resume tap starts claude with --resume and the session id, argv unchanged', async () => {
  const h = harness({ profiles: PROFILES })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.platform.files.set(CLAUDE_PATH, { isFile: true, size: 1 })
  h.agent.transcripts = [{ id: SID, path: CLAUDE_PATH, cwd: STOLIK, title: 'Claude task', mtime: 1_000, entrypoint: 'cli' }]
  await h.chat.inbound(textFrom('/resume'))
  await flush()
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  const data = String((list.opts?.rows as Array<Array<{ data: string }>>)[0][0].data)
  await h.chat.callback({ pressId: 'cbK', data, message: list.id, from: OWNER })
  await flush()
  assert.equal(h.agent.startedSessions.length, 1, 'claude started')
  assert.deepEqual(h.agent.startedSessions[0].extra, ['--resume', SID])
})

test('a read-only pi run that crashes resumes read-only, by autoResume and by the Resume button', async () => {
  const auto = await piStarted(PROFILES_AUTO, { readOnly: true })
  assert.equal(auto.pi.specs[0].readOnly, true, 'the first start is read-only')
  auto.platform.files.set(auto.statePath, { isFile: true, size: 1 })
  await hostDies(auto)
  await run(auto, 1)
  assert.equal(auto.pi.specs.length, 2, 'autoResume restarted the run')
  assert.equal(auto.pi.specs[1].resumeId, auto.stateId)
  assert.equal(auto.pi.specs[1].readOnly, true, 'the resume stays read-only')

  const button = await piStarted(PROFILES, { readOnly: true })
  button.platform.files.set(button.statePath, { isFile: true, size: 1 })
  await hostDies(button)
  await run(button, 1)
  const notice = interrupted(button)[0] as { opts?: { rows?: Array<Array<{ data: string }>> } }
  await button.chat.callback({ pressId: 'cbR', data: notice.opts?.rows?.[0]?.[0]?.data ?? '', message: tgMsg(1), from: OWNER })
  await flush()
  assert.equal(button.pi.specs.length, 2, 'the Resume button started it')
  assert.equal(button.pi.specs[1].readOnly, true, 'the button resume stays read-only')
})

test('autoResume gives up after two resumes within ten minutes: the third crash gets the notice with Resume', async () => {
  const h = await piStarted(PROFILES_AUTO)
  h.platform.files.set(h.statePath, { isFile: true, size: 1 })
  let conn = h.conn
  let pid = PI_PID
  for (let n = 1; n <= 2; n++) {
    h.platform.dead.add(pid)
    h.pi.disconnect(conn)
    await flush()
    await run(h, 1)
    assert.equal(h.pi.specs.length, n + 1, `automatic resume ${n}`)
    pid = PI_PID + n
    conn = new FakeConn()
    h.pi.receive(conn, { t: 'register', claudePid: null, agent: 'pi', agentPid: pid, cwd: STOLIK, spawnToken: h.pi.spawnTokens[n] })
    await flush()
    h.clock.advance(SPAWN_FLUSH_DELAY_MS + 1)
    await flush()
  }
  h.platform.dead.add(pid)
  h.pi.disconnect(conn)
  await flush()
  await run(h, 1)
  assert.equal(h.pi.specs.length, 3, 'no third automatic resume')
  const notices = interrupted(h)
  assert.equal(notices.length, 1, `one notice, got: ${JSON.stringify(h.chat.texts())}`)
  const button = (notices[0] as { opts?: { rows?: Array<Array<{ data: string }>> } }).opts?.rows?.[0]?.[0]
  assert.match(button?.data ?? '', /^rt:u:[0-9a-f]{8}$/, 'the notice carries the Resume button')
})
