// An auto-attach over a refused-list file: the lookups are recorded, and a trusted session attaches with no desk.
function persistRig(h: Awaited<ReturnType<typeof setup>>['h'], file: string, sessions: Record<string, OcSessionInfo>) {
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
    attach: async () => {},
    refusedFile: file,
  })
  return { auto, calls }
}

test('refuse survives a new instance: an owner detach is not attached again until a tap allows it', async (t) => {
  const { h } = await setup()
  h.agent.trusted.add(PROJ)
  const dir = mkdtempSync(join(tmpdir(), 'oc-refused-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'opencode-refused.json')
  const sessions = { s20: sess('s20', PROJ) }
  persistRig(h, file, sessions).auto.refuse('s20')
  assert.equal((statSync(file).mode & 0o777).toString(8), '600')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), ['s20'])
  const restarted = persistRig(h, file, sessions)
  await restarted.auto('s20')
  assert.deepEqual(restarted.calls, [])
  restarted.auto.allow('s20')
  await restarted.auto('s20')
  assert.deepEqual(restarted.calls, ['s20'])
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [])
})

test('a folder rejection is not persisted: after a restart the session is looked up again', async (t) => {
  const { h } = await setup()
  const dir = mkdtempSync(join(tmpdir(), 'oc-refused-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'opencode-refused.json')
  const sessions = { s21: sess('s21', `${HOME}/other`) }
  await persistRig(h, file, sessions).auto('s21')
  const restarted = persistRig(h, file, sessions)
  await restarted.auto('s21')
  assert.deepEqual(restarted.calls, ['s21'])
})

// Opencode desk sessions in the router (T5a): backend events end turns like the Stop hook, a desk session gets its
// folder topic, and a topic message reaches the backend. Fake ports and a stub backend, group mode.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tgChat, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { attachDesk, onAgentEvent, type DeskInfo } from '../src/router/handlers/agent-events.ts'
import { makeAutoAttach, restoreDesk, REJECTED_CAP } from '../src/router/desk-attach.ts'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OcSessionInfo } from '../src/adapters/agent/opencode-service-client.ts'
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

// Auto-attach (T5b): the lookup is a map of sessions; realpath is the identity (the test paths are real).
function autoRig(h: Awaited<ReturnType<typeof setup>>['h'], desk: DeskStub, sessions: Record<string, OcSessionInfo>, folders: string[] = []) {
  const calls: string[] = []
  const auto = makeAutoAttach({
    home: HOME,
    folders,
    realpath: (p) => p,
    isTrusted: (real) => h.agent.isTrusted(real),
    fetchSession: async (id) => {
      calls.push(id)
      return sessions[id] ?? null
    },
    attach: (info) => attachDesk(h.router, desk, info),
  })
  return { auto, calls }
}

function sess(id: string, dir: string, parentID: string | null = null): OcSessionInfo {
  return { id, title: 't', dir, lastAt: null, parentID }
}

test('auto: a session in a trusted folder attaches to the registry as an opencode-desk session', async () => {
  const { h, desk } = await setup()
  h.agent.trusted.add(PROJ)
  const { auto } = autoRig(h, desk, { s2: sess('s2', PROJ) })
  await auto('s2')
  assert.equal(h.router.registry.get('oc:s2' as SessionKey)?.agent, 'opencode-desk')
  assert.ok(desk.attached.some((i) => i.id === 's2'))
})

test('auto: a session in a folder listed in opencodeFolders (~ expanded) attaches', async () => {
  const { h, desk } = await setup()
  const dir = `${HOME}/listed`
  const { auto } = autoRig(h, desk, { s3: sess('s3', dir) }, ['~/listed'])
  await auto('s3')
  assert.equal(h.router.registry.get('oc:s3' as SessionKey)?.cwd, dir)
})

test('auto: an untrusted folder does not attach, and the second event for it makes no request', async () => {
  const { h, desk } = await setup()
  const { auto, calls } = autoRig(h, desk, { s4: sess('s4', `${HOME}/other`) })
  await auto('s4')
  await auto('s4')
  assert.equal(h.router.registry.get('oc:s4' as SessionKey), undefined)
  assert.deepEqual(calls, ['s4'])
})

test('auto: a session with a parentID (a subagent) does not attach even in a trusted folder', async () => {
  const { h, desk } = await setup()
  h.agent.trusted.add(PROJ)
  const { auto } = autoRig(h, desk, { s5: sess('s5', PROJ, 'parent') })
  await auto('s5')
  assert.equal(h.router.registry.get('oc:s5' as SessionKey), undefined)
})

test('auto: a failed lookup is not remembered, so a later event asks again', async () => {
  const { h, desk } = await setup()
  const { auto, calls } = autoRig(h, desk, {})
  await auto('s6')
  await auto('s6')
  assert.deepEqual(calls, ['s6', 's6'])
})

test('auto: the rejected set is capped, the oldest id is looked up again', async () => {
  const { h, desk } = await setup()
  const sessions: Record<string, OcSessionInfo> = {}
  for (let i = 0; i <= REJECTED_CAP; i++) sessions[`r${i}`] = sess(`r${i}`, `${HOME}/other`)
  const { auto, calls } = autoRig(h, desk, sessions)
  for (let i = 0; i <= REJECTED_CAP; i++) await auto(`r${i}`)
  await auto('r0')
  assert.equal(calls.filter((c) => c === 'r0').length, 2)
  await auto(`r${REJECTED_CAP}`)
  assert.equal(calls.filter((c) => c === `r${REJECTED_CAP}`).length, 1)
})

test('restoreDesk: a session attached before the restart gets its registry entry back', async () => {
  const { h } = await setup()
  const saved = { id: 'ses9', dir: PROJ, title: 'old', key: 'oc:ses9' as SessionKey }
  const desk = { attached: () => [saved], attach: (i: DeskInfo) => ('oc:' + i.id) as SessionKey }
  await restoreDesk(h.router, desk)
  assert.equal(h.router.registry.get('oc:ses9' as SessionKey)?.agent, 'opencode-desk')
})

test('router stop stops the desk backend', async () => {
  const { h, desk } = await setup()
  let stops = 0
  desk.stop = async () => {
    stops += 1
  }
  await h.router.stop()
  assert.equal(stops, 1)
})

test('a notify with no claude pid from the desk folder is the desk session, not a new one; a reply to it routes there', async () => {
  const { h, desk, texts } = await setup()
  const note = new FakeConn()
  h.agent.receive(note, { t: 'notify', claudePid: null, cwd: PROJ, text: 'Own note from the desk.', kind: 'requested' })
  await flush()
  assert.equal(note.sent[0]?.delivered, true)
  assert.equal(h.router.registry.get('cwd:' + PROJ), undefined, 'no pid-less claude session is created')
  assert.equal(h.router.registry.list().some((x) => x.name.includes('#')), false, 'no vodka#2-style name')
  const hits = texts('Own note from the desk.')
  assert.equal(hits.length, 1)
  const sentId = hits[0].id
  assert.equal(h.router.msgMap.get(sentId)?.key, KEY, 'the outbound message is recorded under the desk session')
  await h.chat.inbound(textFrom('and then?', { chat: topicChat, replyToId: sentId, replyToText: 'Own note from the desk.' }))
  await flush()
  assert.equal(desk.sent.length, 1)
  assert.match(desk.sent[0].content, /and then\?$/)
})
