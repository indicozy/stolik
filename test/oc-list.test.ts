// /oc (T6): the desk's picker and its tap, and /close of a desk session (detach, never a kill). A fake desk port that
// mirrors app.ts (detach refuses the auto-attach, attach allows it again); group mode, folder topic THREAD.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tgChat, tgThread } from '../src/adapters/chat/tg-ids.ts'
import type { OcSessionInfo } from '../src/adapters/agent/opencode-service-client.ts'
import { serviceKey } from '../src/adapters/agent/opencode-service.ts'
import { attachDesk, type DeskInfo } from '../src/router/handlers/agent-events.ts'
import { makeAutoAttach, type AutoAttach } from '../src/router/desk-attach.ts'
import { OC_LAST_TEXT_MAX, OC_LIST_MAX, OC_PENDING_TTL_MS, parseOcCallback } from '../src/router/handlers/oc-list.ts'
import type { DeskPort, Router } from '../src/router/core.ts'
import { sweepIdle } from '../src/router/close.ts'
import { MINUTE } from '../src/brain/common.ts'
import type { SessionKey } from '../src/brain/sessions.ts'
import type { ButtonPress } from '../src/brain/chat-types.ts'
import { FakeAgent, HOME, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'

const GROUP_ID = tgChat(-1001234567890)
const THREAD = 100
const PROJ = `${HOME}/proj`
const STOLIK = `${HOME}/stolik`
const KEY = serviceKey('ses1')
const topicChat = { kind: 'home' as const, id: GROUP_ID, thread: tgThread(THREAD) }
const GENERAL = { kind: 'home' as const, id: GROUP_ID, thread: null }

type Rows = Array<Array<{ text: string; data: string }>>

// The stub backend: records attach calls; the desk keeps what it attaches.
class DeskStub extends FakeAgent {
  readonly attached: DeskInfo[] = []
  // The sessions whose service is connected (isConnected): none unless a test adds one.
  readonly connected = new Set<SessionKey>()
  isConnected(key: SessionKey): boolean {
    return this.connected.has(key)
  }
  attach(info: DeskInfo): SessionKey {
    this.attached.push(info)
    return serviceKey(info.id)
  }
}

// The desk port: sessions and last text are set per test; detach refuses the auto-attach, attach allows it, release does neither (app.ts).
class Port implements DeskPort {
  router!: Router
  desk!: DeskStub
  auto: AutoAttach | null = null
  sessions: OcSessionInfo[] | null = []
  text: string | null = null
  readonly listed: number[] = []
  readonly detached: SessionKey[] = []
  readonly released: SessionKey[] = []
  async list(limit: number): Promise<OcSessionInfo[] | null> {
    this.listed.push(limit)
    return this.sessions
  }
  async lastText(): Promise<string | null> {
    return this.text
  }
  async attach(info: DeskInfo): Promise<void> {
    this.auto?.allow(info.id)
    await attachDesk(this.router, this.desk, info)
  }
  detach(key: SessionKey): void {
    this.detached.push(key)
    this.auto?.refuse(key.replace(/^oc:/, ''))
  }
  release(key: SessionKey): void {
    this.released.push(key)
  }
}

async function setup(opts: { desk?: boolean; idleCloseMinutes?: number } = {}) {
  const desk = new DeskStub()
  const port = new Port()
  port.desk = desk
  const h = harness({
    groupId: GROUP_ID,
    deskAgent: desk,
    desk: opts.desk === false ? undefined : port,
    idleCloseMinutes: opts.idleCloseMinutes,
  })
  port.router = h.router
  await h.router.start()
  return { h, desk, port }
}

// Registers the desk session ses1 in PROJ, with its folder topic (THREAD).
async function attachSes1(h: Awaited<ReturnType<typeof setup>>['h'], desk: DeskStub) {
  await attachDesk(h.router, desk, { id: 'ses1', dir: PROJ, title: 'desk' })
  const s = h.router.registry.get(KEY)
  if (!s) throw new Error('desk session not registered')
  return s
}

function sess(id: string, dir: string, title: string, parentID: string | null = null): OcSessionInfo {
  return { id, title, dir, lastAt: null, parentID }
}

// The buttons of the last picker sent.
function pickerRows(h: Awaited<ReturnType<typeof setup>>['h']): Rows {
  const m = h.chat.sent.filter((s) => s.opts?.rows).at(-1)
  if (!m) throw new Error('no picker sent')
  return (m.opts?.rows ?? []) as Rows
}

function tap(h: Awaited<ReturnType<typeof setup>>['h'], data: string): Promise<void> {
  return h.chat.callback({ pressId: 'p1', data, message: null, from: OWNER as ButtonPress['from'], chat: GENERAL })
}

test('/oc lists top-level sessions only: no children, no temp folders, no empty folder, newest first', async () => {
  const { h, port } = await setup()
  const many = Array.from({ length: 12 }, (_, i) => sess(`n${i}`, `${HOME}/n${i}`, `n${i}`))
  port.sessions = [
    sess('a1', `${HOME}/a`, 'alpha'),
    sess('c1', `${HOME}/a`, 'childy', 'a1'),
    sess('t1', '/tmp/scratch', 'tempy'),
    sess('b1', `${HOME}/b`, 'beta'),
    sess('e1', '', 'emptyy'),
    ...many,
  ]
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  assert.deepEqual(port.listed, [40])
  const rows = pickerRows(h)
  assert.equal(rows.length, OC_LIST_MAX)
  const labels = rows.map((r) => r[0].text)
  assert.ok(labels[0].includes('alpha'))
  assert.ok(labels[1].includes('beta'))
  assert.ok(labels[2].includes('n0'))
  assert.ok(labels[9].includes('n7'), 'the list is cut to ten')
  for (const bad of ['childy', 'tempy', 'emptyy']) assert.ok(!labels.some((l) => l.includes(bad)), bad)
  assert.deepEqual(rows.map((r) => parseOcCallback(r[0].data)?.idx), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('/oc marks an attached session with a check, and lists only the topic folder in a folder topic', async () => {
  const { h, desk, port } = await setup()
  await attachSes1(h, desk)
  port.sessions = [sess('p2', PROJ, 'second'), sess('o1', `${HOME}/other`, 'elsewhere'), sess('ses1', PROJ, 'desk')]
  await h.chat.inbound(textFrom('/oc', { chat: topicChat }))
  const rows = pickerRows(h)
  const labels = rows.map((r) => r[0].text)
  assert.equal(labels.length, 2)
  assert.ok(labels.every((l) => !l.includes('elsewhere')), 'another folder is not offered')
  assert.ok(labels.find((l) => l.includes('desk'))?.startsWith('✓ '), 'the attached session has a check')
  assert.ok(!labels.find((l) => l.includes('second'))?.startsWith('✓'))
  assert.equal(h.chat.sent.at(-1)?.opts?.thread, tgThread(THREAD), 'the picker is sent into the topic')
})

test('/oc with the desk off says so', async () => {
  const { h } = await setup({ desk: false })
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  assert.ok(h.chat.sent.some((s) => s.text === 'opencode desk sessions are off.'))
})

test('/oc when the service endpoint is null says the service is not running', async () => {
  const { h, port } = await setup()
  port.sessions = null
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  assert.ok(h.chat.sent.some((s) => s.text === 'opencode service is not running'))
  assert.equal(h.chat.sent.filter((s) => s.opts?.rows).length, 0)
})

test('a tap on an expired picker says so and attaches nothing', async () => {
  const { h, port } = await setup()
  port.sessions = [sess('a1', `${HOME}/a`, 'alpha')]
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  const id = parseOcCallback(pickerRows(h)[0][0].data)?.pendingId
  assert.ok(id)
  h.clock.advance(OC_PENDING_TTL_MS + 1)
  await tap(h, `oc:${id}:0`)
  assert.ok(h.chat.answers.some((a) => a.text === 'expired, send /oc again'))
  assert.equal(h.router.registry.get(serviceKey('a1')), undefined)
})

test('a tap attaches a session in an untrusted folder, and posts its last text cut to the limit', async () => {
  const { h, port } = await setup()
  port.sessions = [sess('a1', `${HOME}/a`, 'alpha')]
  port.text = 'y'.repeat(OC_LAST_TEXT_MAX + 300)
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  const id = parseOcCallback(pickerRows(h)[0][0].data)?.pendingId
  assert.ok(id)
  await tap(h, `oc:${id}:0`)
  await flush()
  const s = h.router.registry.get(serviceKey('a1'))
  assert.equal(s?.agent, 'opencode-desk', 'attached although the folder is not trusted')
  assert.ok(h.chat.sent.some((m) => m.text.startsWith('Attached alpha.')))
  const posted = h.chat.sent.filter((m) => m.text.startsWith('y'))
  assert.equal(posted.length, 1)
  assert.equal(posted[0].text.length, OC_LAST_TEXT_MAX)
})

test('/close of a desk session detaches it, keeps the opencode session, and kills nothing', async () => {
  const { h, desk, port } = await setup()
  await attachSes1(h, desk)
  await h.chat.inbound(textFrom('/close', { chat: topicChat }))
  await flush()
  assert.deepEqual(port.detached, [KEY])
  assert.equal(h.router.registry.get(KEY), undefined)
  assert.ok(h.chat.sent.some((m) => /^\[.+\] Detached \(the opencode session itself is kept\)\.$/.test(m.text)))
  assert.equal(h.platform.signals.length, 0, 'no signal to a process')
  assert.deepEqual(h.agent.killedSessions, [], 'no tmux session is killed')
})

test('under auto, a detached session does not re-attach on its next desk turn; a tap attaches it again', async () => {
  const { h, desk, port } = await setup()
  h.agent.trusted.add(PROJ)
  const sessions: Record<string, OcSessionInfo> = { ses1: sess('ses1', PROJ, 'desk') }
  const calls: string[] = []
  const auto = makeAutoAttach({
    home: HOME,
    folders: [],
    realpath: (p) => p,
    isTrusted: (real) => h.agent.isTrusted(real),
    fetchSession: async (id) => {
      calls.push(id)
      return sessions[id] ?? null
    },
    attach: (info) => attachDesk(h.router, desk, info),
  })
  port.auto = auto
  await attachSes1(h, desk)
  await h.chat.inbound(textFrom('/close', { chat: topicChat }))
  await flush()
  assert.equal(h.router.registry.get(KEY), undefined)

  // The desk turn: the backend reports the unattached session to the auto-attach handler.
  await auto('ses1')
  await auto('ses1')
  assert.deepEqual(calls, [], 'a refused session is not even looked up')
  assert.equal(h.router.registry.get(KEY), undefined)

  // The owner taps it in the picker: it attaches again.
  port.sessions = [sessions.ses1]
  await h.chat.inbound(textFrom('/oc', { chat: GENERAL }))
  const id = parseOcCallback(pickerRows(h)[0][0].data)?.pendingId
  assert.ok(id)
  await tap(h, `oc:${id}:0`)
  await flush()
  assert.equal(h.router.registry.get(KEY)?.agent, 'opencode-desk')
})

test('oc <project>: msg is still the start path, and /oc does not take it', async () => {
  const opencodeAgent = new FakeAgent()
  const port = new Port()
  const desk = new DeskStub()
  port.desk = desk
  const h = harness({ opencodeAgent, desk: port, deskAgent: desk })
  port.router = h.router
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  await h.chat.inbound(textFrom('oc stolik: hi'))
  assert.deepEqual(opencodeAgent.startedSessions, [{ project: 'stolik', dir: STOLIK, extra: [] }])
  assert.deepEqual(port.listed, [], 'the picker is not sent for it')
  assert.ok(!h.chat.sent.some((s) => s.text.includes('Pick an opencode session')))
})

// The idle sweep releases an idle desk session: it leaves the registry, silently, and is not refused, so its next turn
// attaches it again. The other cases keep it: recent, in a turn the service still tracks, and idleCloseMinutes 0.
test('an idle desk session is released silently, not refused, and auto-attaches on its next turn', async () => {
  const { h, desk, port } = await setup({ idleCloseMinutes: 60 })
  h.agent.trusted.add(PROJ)
  const sessions: Record<string, OcSessionInfo> = { ses1: sess('ses1', PROJ, 'desk') }
  const calls: string[] = []
  const auto = makeAutoAttach({
    home: HOME,
    folders: [],
    realpath: (p) => p,
    isTrusted: (real) => h.agent.isTrusted(real),
    fetchSession: async (id) => {
      calls.push(id)
      return sessions[id] ?? null
    },
    attach: (info) => attachDesk(h.router, desk, info),
  })
  port.auto = auto
  await attachSes1(h, desk)
  const sentBefore = h.chat.sent.length
  h.clock.advance(61 * MINUTE)
  sweepIdle(h.router, h.clock.now())
  assert.deepEqual(port.released, [KEY])
  assert.deepEqual(port.detached, [], 'not refused: no auto-attach refusal')
  assert.equal(h.router.registry.get(KEY), undefined)
  assert.equal(h.chat.sent.length, sentBefore, 'nothing said in the chat')
  assert.equal(h.platform.signals.length, 0, 'nothing killed')

  // The next desk turn attaches it again.
  await auto('ses1')
  assert.deepEqual(calls, ['ses1'])
  assert.equal(h.router.registry.get(KEY)?.agent, 'opencode-desk')
})

test('a desk session with recent activity or a recent send stays in the registry', async () => {
  const { h, desk, port } = await setup({ idleCloseMinutes: 60 })
  const s = await attachSes1(h, desk)
  h.clock.advance(50 * MINUTE)
  s.lastSentAt = h.clock.now()
  h.clock.advance(20 * MINUTE)
  sweepIdle(h.router, h.clock.now())
  assert.deepEqual(port.released, [])
  assert.equal(h.router.registry.get(KEY)?.key, KEY)
})

test('a desk session in a turn that its service still tracks stays', async () => {
  const { h, desk, port } = await setup({ idleCloseMinutes: 60 })
  const s = await attachSes1(h, desk)
  s.inTurn = true
  desk.connected.add(KEY)
  h.clock.advance(61 * MINUTE)
  sweepIdle(h.router, h.clock.now())
  assert.deepEqual(port.released, [])
  assert.ok(h.router.registry.get(KEY))
})

test('a desk session with a stale turn and no connection is released', async () => {
  const { h, desk, port } = await setup({ idleCloseMinutes: 60 })
  const s = await attachSes1(h, desk)
  s.inTurn = true
  h.clock.advance(61 * MINUTE)
  sweepIdle(h.router, h.clock.now())
  assert.deepEqual(port.released, [KEY])
  assert.equal(h.router.registry.get(KEY), undefined)
})

test('idleCloseMinutes 0 keeps an idle desk session', async () => {
  const { h, desk, port } = await setup({ idleCloseMinutes: 0 })
  await attachSes1(h, desk)
  h.clock.advance(600 * MINUTE)
  sweepIdle(h.router, h.clock.now())
  assert.deepEqual(port.released, [])
  assert.ok(h.router.registry.get(KEY))
})
