// Stage 4c (docs/plan-profiles.md): the chat side of the backends. /profiles shows each backend's state, /backends lists
// them and stops one that stolik started, and the router warns once in General when the PC goes to desk mode while a
// backend stolik started still runs. Fakes only.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AcquireResult, Backends } from '../src/router/backends.ts'
import { resolveProfiles } from '../src/brain/profiles.ts'
import { sweep } from '../src/router/handlers/timers.ts'
import { FakeAgent, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const STOLIK = `${HOME}/stolik`
const BACKEND = { start: null, stop: null, health: null, launchPrefix: [], desk: 'allow' as const, maxSessions: 2, graceMinutes: 5, startTimeoutSec: 60 }

// A fake Backends: health, status and stopNow are configurable per test.
class FakeBackends {
  up = true
  sessions = 0
  startedByStolik = true
  graceEndsAt: number | null = null
  started: string[] = ['gpu']
  stopResult: AcquireResult = { ok: true }
  stopped: string[] = []
  has(name: string): boolean {
    return name === 'gpu'
  }
  async health(): Promise<boolean> {
    return this.up
  }
  status(name: string) {
    return { up: this.up, sessions: this.sessions, startedByStolik: this.startedByStolik, stopping: this.graceEndsAt !== null, graceEndsAt: this.graceEndsAt, name }
  }
  stolikStarted(): string[] {
    return [...this.started]
  }
  async stopNow(name: string): Promise<AcquireResult> {
    this.stopped.push(name)
    return this.stopResult
  }
  async acquire(): Promise<AcquireResult> {
    return { ok: true }
  }
  release(): void {}
  asBackends(): Backends {
    return this as unknown as Backends
  }
}

function config(withBackend: boolean) {
  return resolveProfiles({
    defaultAgent: 'claude',
    backends: withBackend ? { gpu: BACKEND } : {},
    profiles: {
      gpu: withBackend ? { engine: 'opencode', model: 'qwen', backend: 'gpu' } : { engine: 'opencode', model: 'qwen' },
      local: { engine: 'opencode', model: 'qwen-local' },
    },
  })
}

async function dm(opts: { backends?: FakeBackends | null } = {}) {
  const backends = opts.backends === null ? undefined : (opts.backends ?? new FakeBackends())
  const h = harness({ opencodeAgent: new FakeAgent(), profiles: config(backends !== undefined), backends: backends?.asBackends() })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  return { h, backends }
}

test('/profiles shows the backend state of a profile with a backend', async () => {
  const { h } = await dm()
  await h.chat.inbound(textFrom('/profiles'))
  await flush()
  assert.ok(h.chat.texts().some((t) => t.includes('backend gpu (up, 0 sessions, started by stolik)')), h.chat.texts().join('\n'))
})

test('/profiles shows one session in the singular', async () => {
  const backends = new FakeBackends()
  backends.sessions = 1
  const { h } = await dm({ backends })
  await h.chat.inbound(textFrom('/profiles'))
  await flush()
  assert.ok(h.chat.texts().some((t) => t.includes('backend gpu (up, 1 session, started by stolik)')), h.chat.texts().join('\n'))
})

test('/backends lists each backend with its sessions and the grace countdown', async () => {
  const backends = new FakeBackends()
  backends.sessions = 1
  backends.up = false
  backends.graceEndsAt = 1_700_000_000_000 + 3 * 60_000
  const { h } = await dm({ backends })
  await h.chat.inbound(textFrom('/backends'))
  await flush()
  const out = h.chat.texts().join('\n')
  assert.match(out, /gpu — down, 1\/2 sessions, started by stolik, stopping in 3 min/)
})

test('/backends with no backends configured says so', async () => {
  const { h } = await dm({ backends: null })
  await h.chat.inbound(textFrom('/backends'))
  await flush()
  assert.deepEqual(h.chat.texts(), ['No backends are configured.'])
})

test('/backends stop stops a backend stolik started, with no sessions', async () => {
  const { h, backends } = await dm()
  await h.chat.inbound(textFrom('/backends stop gpu'))
  await flush()
  assert.deepEqual(backends!.stopped, ['gpu'])
  assert.ok(h.chat.texts().includes('Stopped gpu.'))
})

test('/backends stop sends the refusal when the backend has sessions', async () => {
  const backends = new FakeBackends()
  backends.stopResult = { ok: false, reason: 'gpu has 1 session; close them first.' }
  const { h } = await dm({ backends })
  await h.chat.inbound(textFrom('/backends stop gpu'))
  await flush()
  assert.ok(h.chat.texts().includes('gpu has 1 session; close them first.'))
})

test('/backends stop refuses a backend stolik did not start', async () => {
  const backends = new FakeBackends()
  backends.stopResult = { ok: false, reason: 'stolik did not start gpu; it stays.' }
  const { h } = await dm({ backends })
  await h.chat.inbound(textFrom('/backends stop gpu'))
  await flush()
  assert.ok(h.chat.texts().includes('stolik did not start gpu; it stays.'))
})

test('/backends with a bad argument shows the usage', async () => {
  const { h, backends } = await dm()
  await h.chat.inbound(textFrom('/backends stop'))
  await flush()
  assert.ok(h.chat.texts().includes('Usage: /backends, or /backends stop <name>.'))
  assert.deepEqual(backends!.stopped, [])
})

test('a desk flip with a stolik-started backend warns once, not again on the next sweep', async () => {
  const { h } = await dm()
  h.platform.mode = 'away'
  sweep(h.router)
  await flush()
  h.platform.mode = 'desk'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  const warnings = h.chat.texts().filter((t) => t.startsWith('The PC is in desk mode'))
  assert.deepEqual(warnings, ["The PC is in desk mode and stolik's gpu still run on the GPU. Send /backends stop gpu to stop it."])
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  assert.equal(h.chat.texts().filter((t) => t.startsWith('The PC is in desk mode')).length, 1)
})

test('the desk warning comes again after away and desk once more', async () => {
  const { h } = await dm()
  h.platform.mode = 'away'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  h.platform.mode = 'desk'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  h.platform.mode = 'away'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  h.platform.mode = 'desk'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  assert.equal(h.chat.texts().filter((t) => t.startsWith('The PC is in desk mode')).length, 2)
})

test('no desk warning when stolik started no backend', async () => {
  const backends = new FakeBackends()
  backends.started = []
  const { h } = await dm({ backends })
  h.platform.mode = 'away'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  h.platform.mode = 'desk'
  h.clock.advance(60_000)
  sweep(h.router)
  await flush()
  assert.equal(h.chat.texts().some((t) => t.startsWith('The PC is in desk mode')), false)
})
