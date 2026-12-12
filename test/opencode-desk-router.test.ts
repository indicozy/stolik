// Opencode desk sessions in the router (T5a): backend events end turns like the Stop hook, a desk session gets its
// folder topic, and a topic message reaches the backend. Fake ports and a stub backend, group mode.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tgChat, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { attachDesk, onAgentEvent, type DeskInfo } from '../src/router/handlers/agent-events.ts'
import type { SessionKey } from '../src/brain/sessions.ts'
import { FakeAgent, FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const GROUP_ID = tgChat(-1001234567890)
const THREAD = 100
const PROJ = `${HOME}/proj`
const KEY = 'oc:ses1' as SessionKey
const MIN = 60_000
const topicChat = { kind: 'home' as const, id: GROUP_ID, thread: tgThread(THREAD) }

// The stub backend: records attach calls and delivers like the desk backend (only connected sessions take messages).
class DeskStub extends FakeAgent {
  readonly attached: DeskInfo[] = []
  attach(info: DeskInfo): SessionKey {
    this.attached.push(info)
    return ('oc:' + info.id) as SessionKey
  }
}

async function setup() {
  const desk = new DeskStub()
  const h = harness({ groupId: GROUP_ID, deskAgent: desk })
  await h.router.start()
  const info: DeskInfo = { id: 'ses1', dir: PROJ, title: 'desk' }
  await attachDesk(h.router, desk, info)
  desk.attachSession(KEY, new FakeConn())
  const s = h.router.registry.get(KEY)
  if (!s) throw new Error('desk session not registered')
  const texts = (t: string) => h.chat.sent.filter((m) => m.text.includes(t))
  return { h, desk, s, texts }
}

test('attachDesk registers the session under its oc key and attaches it', async () => {
  const { desk, s } = await setup()
  assert.equal(s.agent, 'opencode-desk')
  assert.equal(s.cwd, PROJ)
  assert.deepEqual(desk.attached.map((i) => i.id), ['ses1'])
})

test('away: a turn-ended event forwards the end-of-turn text once, into the folder topic', async () => {
  const { h, s, texts } = await setup()
  h.platform.away = true
  await onAgentEvent(h.router, { type: 'user-prompted', key: KEY })
  h.clock.advance(10 * MIN)
  await onAgentEvent(h.router, { type: 'turn-ended', key: KEY, stopHookActive: false, lastMessage: 'All done here.' })
  const hits = texts('All done here.')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].opts?.thread, tgThread(THREAD))
  assert.equal(s.waiting, true)
})

test('at the desk, a turn-ended event the phone did not start forwards nothing', async () => {
  const { h, texts } = await setup()
  h.platform.away = false
  await onAgentEvent(h.router, { type: 'turn-ended', key: KEY, stopHookActive: false, lastMessage: 'Quiet answer.', fromChat: false })
  assert.equal(texts('Quiet answer.').length, 0)
})

test('at the desk, a turn the phone started is answered once, quoting the pending Telegram message', async () => {
  const { h, s, desk, texts } = await setup()
  h.platform.away = false
  await h.chat.inbound(textFrom('what now?', { chat: topicChat }))
  await flush()
  assert.equal(desk.sent.length, 1)
  assert.equal(desk.sent[0].content, 'what now?')
  const pending = s.pendingTg
  assert.ok(pending, 'the topic message is pending')
  await onAgentEvent(h.router, { type: 'turn-ended', key: KEY, stopHookActive: false, lastMessage: 'Phone answer.', fromChat: true })
  const hits = texts('Phone answer.')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].opts?.replyTo, pending.messageId)
  assert.equal(s.pendingTg, null)
})

test('keepPending leaves the pending Telegram message set', async () => {
  const { h, s, texts } = await setup()
  h.platform.away = false
  await h.chat.inbound(textFrom('first', { chat: topicChat }))
  await flush()
  assert.ok(s.pendingTg)
  await onAgentEvent(h.router, { type: 'turn-ended', key: KEY, stopHookActive: false, lastMessage: 'Kept answer.', fromChat: true, keepPending: true })
  assert.equal(texts('Kept answer.').length, 1)
  assert.ok(s.pendingTg, 'still pending')
})

test('an inbound topic message reaches the stub backend', async () => {
  const { h, desk } = await setup()
  await h.chat.inbound(textFrom('hello desk', { chat: topicChat }))
  await flush()
  assert.equal(desk.sent.length, 1)
  assert.equal(desk.sent[0].key, KEY)
  assert.equal(desk.sent[0].content, 'hello desk')
})

test('an unknown session key is ignored', async () => {
  const { h, texts } = await setup()
  await onAgentEvent(h.router, { type: 'turn-ended', key: 'oc:nobody' as SessionKey, stopHookActive: false, lastMessage: 'ghost', fromChat: true })
  assert.equal(texts('ghost').length, 0)
})
