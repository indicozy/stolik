// Stage 4b (docs/plan-profiles.md): the router starts and releases backends with sessions. A start on a profile with a
// backend takes the backend slot (acquire with the spawn token) before the session starts; a refusal, a failed spawn or a
// session that is gone gives the slot back (release, once). The quota gate follows the default profile's quota. Fakes only.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AcquireResult, Backends } from '../src/router/backends.ts'
import { resolveProfiles } from '../src/brain/profiles.ts'
import { NULL_PID_TTL_MS } from '../src/brain/sessions.ts'
import { releaseSessionBackend, resumeEnded } from '../src/router/spawn.ts'
import { sweep } from '../src/router/handlers/timers.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { newTopic } from '../src/brain/topics.ts'
import { newRouteId, type RoutePending } from '../src/router/shared.ts'
import { putRoutePending } from '../src/router/handlers/route.ts'
import { FakeAgent, FakeConn, HOME, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'

const STOLIK = `${HOME}/stolik`
const GROUP = -1001234567890
const THREAD = 100
const topicChat = { kind: 'home' as const, id: tgChat(GROUP), thread: tgThread(THREAD) }

// A fake Backends: the calls the router makes, recorded; acquire's result is configurable.
class FakeBackends {
  acquires: Array<{ name: string; key: string }> = []
  releases: Array<{ name: string; key: string }> = []
  // Keys a router restart left behind (restored holds) and the backend each key holds on.
  restored = new Map<string, { backend: string; profile: string }>()
  holds = new Map<string, string>()
  up = true
  result: AcquireResult = { ok: true }
  async acquire(name: string, key: string): Promise<AcquireResult> {
    this.acquires.push({ name, key })
    if (this.result.ok) this.holds.set(key, name)
    return this.result
  }
  release(name: string, key: string): void {
    this.releases.push({ name, key })
  }
  releaseKey(key: string): void {
    const name = this.holds.get(key)
    if (name === undefined) return
    this.holds.delete(key)
    this.releases.push({ name, key })
  }
  claimRestored(key: string): { backend: string; profile: string } | null {
    const hold = this.restored.get(key)
    if (hold === undefined) return null
    this.restored.delete(key)
    this.holds.set(key, hold.backend)
    return hold
  }
  status(name: string) {
    return { up: this.up, sessions: 0, startedByStolik: false, stopping: false, graceEndsAt: null, name }
  }
  asBackends(): Backends {
    return this as unknown as Backends
  }
}

// An agent whose start always fails (the spawn did not start).
class FailingAgent extends FakeAgent {
  async startSession(): Promise<string> {
    throw new Error('boom')
  }
}

const BACKEND = { start: null, stop: null, health: null, launchPrefix: [], desk: 'allow' as const, maxSessions: 2, graceMinutes: 5, startTimeoutSec: 60 }

// Default profile claude (quota claude); `gpu` is an opencode profile on the backend `gpu`; `local` has no backend.
function config(defaultProfile?: string) {
  return resolveProfiles({
    defaultAgent: 'claude',
    defaultProfile,
    backends: { gpu: BACKEND },
    profiles: {
      gpu: { engine: 'opencode', model: 'qwen', backend: 'gpu' },
      local: { engine: 'opencode', model: 'qwen-local' },
    },
  })
}

// A direct-message router with STOLIK trusted and the opencode engine faked (the profile's engine).
async function dm(opts: { backends?: FakeBackends | null; agent?: FakeAgent; defaultProfile?: string } = {}) {
  const opencodeAgent = opts.agent ?? new FakeAgent()
  const backends = opts.backends === null ? undefined : (opts.backends ?? new FakeBackends())
  const h = harness({ opencodeAgent, profiles: config(opts.defaultProfile), backends: backends?.asBackends() })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  return { h, opencodeAgent, backends }
}

test('a start on a profile with a backend takes the slot with the spawn token, then starts the session', async () => {
  const { h, opencodeAgent, backends } = await dm()
  await h.chat.inbound(textFrom('new stolik @gpu: hi'))
  await flush()
  assert.equal(backends!.acquires.length, 1)
  assert.equal(backends!.acquires[0].name, 'gpu')
  assert.equal(backends!.acquires[0].key, opencodeAgent.spawnTokens[0])
  assert.equal(opencodeAgent.startedSessions.length, 1)
  assert.deepEqual(backends!.releases, [], 'a started session keeps its slot')
})

test('"Starting <backend>…" is sent when the backend is not up', async () => {
  const backends = new FakeBackends()
  backends.up = false
  const { h, opencodeAgent } = await dm({ backends })
  await h.chat.inbound(textFrom('new stolik @gpu: hi'))
  await flush()
  assert.ok(h.chat.texts().includes('Starting gpu…'))
  assert.equal(opencodeAgent.startedSessions.length, 1)
})

test('"Starting <backend>…" is not sent when the backend is up', async () => {
  const { h } = await dm()
  await h.chat.inbound(textFrom('new stolik @gpu: hi'))
  await flush()
  assert.equal(h.chat.texts().some((t) => t.startsWith('Starting gpu')), false)
})

test('a refusal sends the reason and the hint to the default profile, and starts nothing', async () => {
  const backends = new FakeBackends()
  backends.result = { ok: false, reason: 'gpu is busy.' }
  const { h, opencodeAgent } = await dm({ backends })
  await h.chat.inbound(textFrom('new stolik @gpu: hi'))
  await flush()
  assert.deepEqual(h.chat.texts(), ['gpu is busy.\nSend /new @claude to use claude instead.'])
  assert.deepEqual(opencodeAgent.startedSessions, [])
  assert.deepEqual(h.agent.startedSessions, [])
})

// A resume has no message in its start queue: the refusal must still be said (it is the only answer the owner gets).
test('a resume whose backend refuses says the reason, and the session can be resumed again', async () => {
  const backends = new FakeBackends()
  backends.result = { ok: false, reason: 'gpu is busy.' }
  const profiles = resolveProfiles({
    defaultAgent: 'claude',
    backends: { gpu: BACKEND },
    profiles: { 'pi-local': { engine: 'pi', model: 'qwen', backend: 'gpu', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } } },
  })
  const piAgent = new FakeAgent()
  const h = harness({ piAgent, profiles, backends: backends.asBackends() })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.platform.files.set('/state/p1.json', { isFile: true, size: 10 })
  await resumeEnded(h.router, { id: 'p1', path: '/state/p1.json', cwd: STOLIK, title: 'old work', lastActive: 0, state: 'ended', engine: 'pi' } as never)
  await flush()
  assert.deepEqual(h.chat.texts(), ['gpu is busy.\nSend /new @claude to use claude instead.'])
  assert.equal(h.router.resumingIds.size, 0)
  assert.equal(h.router.spawns.size, 0)
  assert.deepEqual(piAgent.startedSessions, [])
})

test('a failed spawn gives the backend slot back once', async () => {
  const backends = new FakeBackends()
  const { h, opencodeAgent } = await dm({ backends, agent: new FailingAgent() })
  await h.chat.inbound(textFrom('new stolik @gpu: hi'))
  await flush()
  assert.equal(backends.acquires.length, 1)
  assert.deepEqual(backends.releases, [{ name: 'gpu', key: backends.acquires[0].key }])
  assert.deepEqual(opencodeAgent.startedSessions, [])
})

test('a session removed by the sweep releases its slot exactly once (idempotent)', async () => {
  const backends = new FakeBackends()
  const { h } = await dm({ backends })
  backends.holds.set('tok-1', 'gpu')
  const s = h.router.registry.upsertFromHook(null, STOLIK, h.clock.now())
  s.profile = 'gpu'
  s.backendKey = 'tok-1'
  h.clock.advance(NULL_PID_TTL_MS + 1)
  sweep(h.router)
  assert.equal(h.router.registry.get(s.key), undefined, 'the session was swept')
  assert.deepEqual(backends.releases, [{ name: 'gpu', key: 'tok-1' }])
  releaseSessionBackend(h.router, s)
  assert.equal(backends.releases.length, 1, 'a second release is a no-op')
})

test('a profile without a backend never calls acquire', async () => {
  const { h, opencodeAgent, backends } = await dm()
  await h.chat.inbound(textFrom('new stolik @local: hi'))
  await flush()
  assert.equal(opencodeAgent.startedSessions.length, 1)
  assert.deepEqual(backends!.acquires, [])
  assert.deepEqual(backends!.releases, [])
})

test('Stop it on a started backend session releases its slot with the spawn token, once', async () => {
  const { h, backends } = await dm()
  // The state a router start leaves behind: a folder picker that knows its started session, and the start queue holding the token.
  const id = newRouteId()
  putRoutePending(h.router, id, {
    mode: 'folder', tmuxName: 'T', folder: STOLIK, folders: [], messageId: tgMsg(20), page: 0,
  } as unknown as RoutePending)
  h.router.spawns.set(STOLIK, {
    project: 'stolik', real: STOLIK, agent: 'opencode', tmuxName: 'T', items: [], timer: null, token: 'tok-1', panePid: null,
    spec: {} as never, profile: 'gpu',
  } as never)

  await h.chat.callback({ pressId: 'k1', data: `rt:k:${id}`, message: tgMsg(20), from: OWNER })
  await flush()
  assert.deepEqual(backends!.releases, [{ name: 'gpu', key: 'tok-1' }])
  assert.equal(h.router.spawns.has(STOLIK), false, 'the start queue is dropped')

  await h.chat.callback({ pressId: 'k2', data: `rt:k:${id}`, message: tgMsg(20), from: OWNER })
  await flush()
  assert.equal(backends!.releases.length, 1, 'a second Stop it releases nothing')
})

// Quota gate: a plain message in a folder topic with no live session starts the default profile, if the router may.
async function topicRouter(defaultProfile: string | undefined, quota: () => Promise<string | null>) {
  const opencodeAgent = new FakeAgent()
  const h = harness({ opencodeAgent, groupId: tgChat(GROUP), profiles: config(defaultProfile), quotaRefusal: quota, startWhenNoSession: true })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.router.topics.push(newTopic(tgThread(THREAD), 'stolik', 'stolik', STOLIK))
  return { h, opencodeAgent }
}

test('quota gate: a default profile with quota none starts without the Claude quota check', async () => {
  let asked = 0
  const { h, opencodeAgent } = await topicRouter('local', async () => { asked++; return 'quota low' })
  await h.chat.inbound(textFrom('hello there', { chat: topicChat }))
  await flush()
  assert.equal(asked, 0)
  assert.equal(opencodeAgent.startedSessions.length, 1)
})

test('quota gate: a default profile with quota claude still applies the check', async () => {
  let asked = 0
  const { h, opencodeAgent } = await topicRouter(undefined, async () => { asked++; return 'quota low' })
  await h.chat.inbound(textFrom('hello there', { chat: topicChat }))
  await flush()
  assert.equal(asked, 1)
  assert.equal(h.agent.startedSessions.length, 0)
  assert.equal(opencodeAgent.startedSessions.length, 0)
  assert.ok(h.chat.texts().some((t) => t.includes('quota low')))
})

test('quota gate: a default profile with quota none but no pi agent starts claude, so the Claude quota gate is asked', async () => {
  let asked = 0
  const profiles = resolveProfiles({
    defaultAgent: 'claude',
    defaultProfile: 'pi-local',
    profiles: { 'pi-local': { engine: 'pi', model: 'qwen', quota: 'none', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } } },
  })
  const h = harness({ profiles, startWhenNoSession: true, quotaRefusal: async () => { asked++; return 'quota low' } })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('stolik: hello there', { messageId: tgMsg(21) }))
  await flush()
  assert.equal(asked, 1, 'the claude fallback is gated by the Claude quota')
  assert.equal(h.agent.startedSessions.length, 0)
  assert.ok(h.chat.texts().some((t) => t.includes('quota low')))
})

// A session that ran before a router restart: its spawn token has a restored hold. The register gives it the hold's
// backend and profile, and its close releases the slot once.
test('a register with a restored token gives the session its backend and profile; its close releases the backend once', async () => {
  const backends = new FakeBackends()
  backends.restored.set('restored-tok', { backend: 'gpu', profile: 'gpu' })
  const { h, opencodeAgent } = await dm({ backends })
  opencodeAgent.receive(new FakeConn(), { t: 'register', claudePid: null, agent: 'opencode', agentPid: 6161, cwd: STOLIK, spawnToken: 'restored-tok' })
  await flush()

  const [s] = h.router.registry.list()
  assert.equal(s.backendKey, 'restored-tok')
  assert.equal(s.profile, 'gpu')
  assert.deepEqual(backends.releases, [], 'a held session keeps its slot')

  h.platform.dead.add(6161)
  sweep(h.router)
  assert.equal(h.router.registry.get(s.key), undefined, 'the session was closed')
  assert.deepEqual(backends.releases, [{ name: 'gpu', key: 'restored-tok' }])
  sweep(h.router)
  assert.equal(backends.releases.length, 1, 'a second close releases nothing')
})

// A restored hold whose profile is gone still releases: the session's end goes by the key, not the profile.
test('a restored hold whose profile no longer exists still releases on close', async () => {
  const backends = new FakeBackends()
  backends.restored.set('gone-tok', { backend: 'retired', profile: 'gone' })
  const { h, opencodeAgent } = await dm({ backends })
  opencodeAgent.receive(new FakeConn(), { t: 'register', claudePid: null, agent: 'opencode', agentPid: 6161, cwd: STOLIK, spawnToken: 'gone-tok' })
  await flush()

  const [s] = h.router.registry.list()
  assert.equal(s.backendKey, 'gone-tok')
  assert.equal(h.router.profiles.profiles.has(s.profile), true, 'the session falls back to a profile that exists')

  h.platform.dead.add(6161)
  sweep(h.router)
  assert.deepEqual(backends.releases, [{ name: 'retired', key: 'gone-tok' }])
})
