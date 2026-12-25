// The pi engine through the router (stage 6a2): a profile with engine pi starts through the pi backend; without a pi backend
// it is refused as not available here; a pi host's turn feed drives idle close (busy is never closed). Fakes only.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveProfiles } from '../src/brain/profiles.ts'
import { MINUTE } from '../src/brain/common.ts'
import { FakeAgent, FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const STOLIK = '/home/u/stolik'
const PI_PID = 7373
const PI_PROJ = '/work/pi-proj'

// The profiles: `pi` is an engine pi profile with its pi block.
const PROFILES = resolveProfiles({
  defaultAgent: 'claude',
  profiles: {
    pi: { engine: 'pi', model: 'qwen', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } },
  },
})

// A pi backend whose turn state the turns set: noteTurn records it, activity reads it (null until the first turn).
class PiFeedAgent extends FakeAgent {
  turn: { busy: boolean; lastActiveAt: number } | null = null
  noteTurn(_key: unknown, busy: boolean, at: number): void {
    this.turn = { busy, lastActiveAt: at }
  }
  activity(_key: unknown): { busy: boolean; lastActiveAt: number } | null {
    return this.turn
  }
}

// The fake process exits on SIGTERM (the registry sweep then drops the session, as it does for a real exit).
function exitOnTerm(h: { platform: { signal: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => boolean; dead: Set<number> } }): void {
  const signal = h.platform.signal.bind(h.platform)
  h.platform.signal = (pid, sig) => {
    const ok = signal(pid, sig)
    if (sig === 'SIGTERM' && pid === PI_PID) h.platform.dead.add(pid)
    return ok
  }
}

// Steps the clock in steps of at most five minutes, letting each sweep and message run.
async function run(h: { clock: { advance: (ms: number) => void } }, minutes: number): Promise<void> {
  for (let left = minutes; left > 0; left -= 5) {
    h.clock.advance(Math.min(5, left) * MINUTE)
    await flush()
  }
}

const sentWith = (h: { chat: { sent: Array<{ text: string; opts?: any }> } }, prefix: string) =>
  h.chat.sent.filter((m) => m.text.startsWith(prefix))
const signalsTo = (h: { platform: { signals: Array<{ pid: number; sig: string }> } }, pid: number) =>
  h.platform.signals.filter((x) => x.pid === pid)


test('a start on an engine pi profile runs through the pi backend, not claude', async () => {
  const pi = new PiFeedAgent()
  const h = harness({ piAgent: pi, profiles: PROFILES })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('new stolik @pi: hi'))
  await flush()
  assert.equal(pi.startedSessions.length, 1, 'the pi backend started the session')
  assert.equal(pi.startedSessions[0].dir, STOLIK)
  assert.equal(h.agent.startedSessions.length, 0, 'claude did not start anything')
})

test('a start on an engine pi profile without a pi backend is refused as not available here', async () => {
  const h = harness({ profiles: PROFILES })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('new stolik @pi: hi'))
  await flush()
  assert.ok(h.chat.texts().includes('pi is not available here.'), `got: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(h.agent.startedSessions.length, 0)
})

test('a pi host that registers without a pi backend is ignored and audited as no-pi-backend', async () => {
  const h = harness({ profiles: PROFILES })
  await h.router.start()
  h.platform.dirs.add(PI_PROJ)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: null, agent: 'pi', agentPid: PI_PID, cwd: PI_PROJ })
  await flush()
  assert.equal(h.router.registry.list().filter((x) => x.agent === 'pi').length, 0)
  assert.ok(h.audit.events.some((e) => e.event === 'register_ignored' && e.reason === 'no-pi-backend'))
})

// A pi session registered with the feed backend, in a DM-mode router with the default 60 minute idle limit.
async function piSession() {
  const pi = new PiFeedAgent()
  const h = harness({ piAgent: pi, profiles: PROFILES })
  await h.router.start()
  exitOnTerm(h)
  h.platform.dirs.add(PI_PROJ)
  const conn = new FakeConn()
  pi.receive(conn, { t: 'register', claudePid: null, agent: 'pi', agentPid: PI_PID, cwd: PI_PROJ })
  await flush()
  const s = h.router.registry.list().find((x) => x.agent === 'pi')
  assert.ok(s, 'the pi session is registered')
  return { ...h, pi, conn, s }
}

test('a pi session idle since its last turn is warned at 55 minutes and closed at 60', async () => {
  const h = await piSession()
  h.pi.receive(h.conn, { t: 'turn', busy: false, at: h.clock.now() })
  await flush()
  await run(h, 54)
  assert.equal(sentWith(h, '💤 Closing this session').length, 0, 'no warning before 55 minutes')
  await run(h, 1)
  assert.equal(sentWith(h, '💤 Closing this session').length, 1, 'warned at 55 minutes')
  await run(h, 5)
  assert.deepEqual(signalsTo(h, PI_PID).map((x) => x.sig), ['SIGTERM'], 'closed at 60 minutes')
  assert.equal(h.chat.sent.filter((m) => m.text.includes('] Closed ')).length, 1)
})

test('a pi session that is busy in its turn is never warned or closed', async () => {
  const h = await piSession()
  h.pi.receive(h.conn, { t: 'turn', busy: true, at: h.clock.now() })
  await flush()
  await run(h, 120)
  assert.equal(sentWith(h, '💤 Closing this session').length, 0)
  assert.equal(signalsTo(h, PI_PID).length, 0)
})

test('a turn message from a claude session is ignored (no backend call, no activity change)', async () => {
  const pi = new PiFeedAgent()
  const h = harness({ piAgent: pi, profiles: PROFILES })
  await h.router.start()
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PI_PROJ })
  await flush()
  const s = h.router.registry.list().find((x) => x.agent === 'claude')
  assert.ok(s, 'the claude session is registered')
  const before = s.lastActive
  h.agent.receive(conn, { t: 'turn', busy: true, at: h.clock.now() })
  await flush()
  assert.equal(pi.turn, null)
  assert.equal(s.lastActive, before)
})

// A pid from a pi host that is not a real process (0, -1 address groups; fractions and strings are not pids) is not kept.
test('a pi register with a pid that is not a process id (0, 1, -5, 1.5, "12") keeps no pid', async () => {
  for (const bad of [0, 1, -5, 1.5, '12' as unknown as number]) {
    const pi = new PiFeedAgent()
    const h = harness({ piAgent: pi, profiles: PROFILES })
    await h.router.start()
    h.platform.dirs.add(PI_PROJ)
    pi.receive(new FakeConn(), { t: 'register', claudePid: null, agent: 'pi', agentPid: bad, cwd: PI_PROJ })
    await flush()
    const s = h.router.registry.list().find((x) => x.agent === 'pi')
    assert.ok(s, `the session is registered with agentPid ${String(bad)}`)
    assert.equal(s.pid, null, `agentPid ${String(bad)} is treated as unknown`)
  }
})

// A turn stamped in the future (a host clock ahead) is clamped to now, so the session still goes idle and closes.
test('a pi turn with a future timestamp is clamped to now, so the idle close still happens', async () => {
  const h = await piSession()
  const future = h.clock.now() + 10 * 60 * MINUTE
  h.pi.receive(h.conn, { t: 'turn', busy: false, at: future })
  await flush()
  assert.equal(h.pi.turn?.lastActiveAt, h.clock.now(), 'the turn is recorded at now, not in the future')
  await run(h, 60)
  assert.deepEqual(signalsTo(h, PI_PID).map((x) => x.sig), ['SIGTERM'], 'closed 60 minutes after the turn')
})
