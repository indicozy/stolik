// Lost replies (docs/plans/lost-replies.md): a chat reply never goes to a session that cannot receive it. A pid-less
// notify (a systemd job's tg-notify) makes no registry entry, a closing session takes no topic messages, and a ghost
// (a session with no channel) is not a candidate for a topic message.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MessageId, ThreadId } from '../src/brain/chat-types.ts'
import { Registry } from '../src/brain/sessions.ts'
import { DISCORD_GUILD, DISCORD_OWNER, FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const LOBBY_CHANNEL = '100000000000000002'
const NOT_CONNECTED = 'Not delivered: proj is not connected right now. Send it again in a moment.'

// A message id in the lobby or in a topic post (the post is a channel: its id is the channel part).
function dcMsg(channel: string, n: number): MessageId {
  return `dc:${channel}:${1_000_000_000_000_000_500n + BigInt(n)}` as MessageId
}

// A group-mode Discord router with one channel session in PROJ (pid 4242), its topic created.
async function discordWithSession(pid = 4242, opts: { quotaRefusal?: () => Promise<string | null> } = {}) {
  const h = harness({ discord: true, groupId: DISCORD_GUILD, ownerUserId: DISCORD_OWNER, ...opts })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd: PROJ })
  await flush()
  return { ...h, conn }
}

function topicOf(chat: { topicOps: Array<{ op: string; threadId?: ThreadId }> }): ThreadId {
  const op = chat.topicOps.find((o) => o.op === 'create')
  assert.ok(op?.threadId, 'a topic was created')
  return op.threadId
}

const topicChat = (topic: ThreadId) => ({ kind: 'home' as const, id: DISCORD_GUILD, thread: topic })

test('pid-less notify in a folder topic, then a reply to it: one start, no "not connected", the first prompt has the quote', async () => {
  const { chat, agent, router, clock } = await discordWithSession(4242, { quotaRefusal: async () => null })
  const topic = topicOf(chat)
  const topicChannel = topic.slice('dc:'.length)
  agent.trusted.add(PROJ)
  for (const s of router.registry.list()) router.registry.remove(s.key)
  const note = new FakeConn()
  agent.receive(note, { t: 'notify', claudePid: null, cwd: PROJ, text: 'Build finished.', kind: 'requested' })
  await flush()
  assert.equal(note.sent[0]?.delivered, true, 'the notify is delivered')
  const sent = chat.sent.find((s) => s.text.includes('Build finished.'))
  assert.ok(sent, 'the notify text reached the topic')
  clock.advance(1000)
  await chat.inbound(textFrom('and then?', {
    messageId: dcMsg(topicChannel, 4),
    fromId: DISCORD_OWNER,
    replyToId: sent.id,
    replyToText: 'Build finished.',
    chat: topicChat(topic),
  }))
  await flush()
  assert.equal(agent.startedSessions.length, 1, 'the reply starts one session')
  assert.ok(!chat.texts().includes(NOT_CONNECTED), JSON.stringify(chat.texts()))
  agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: agent.spawnTokens[0] })
  clock.advance(1000)
  await flush()
  assert.match(agent.sent.at(-1)?.content ?? '', /^\[reply to #.*: "Build finished\."\]\nand then\?$/s, 'the first prompt quotes the notify')
})

test('the same pid-less notify leaves the registry empty; two notifies in a row both get delivered', async () => {
  const { chat, agent, router, clock } = await discordWithSession()
  for (const s of router.registry.list()) router.registry.remove(s.key)
  for (const text of ['first note', 'second note']) {
    const note = new FakeConn()
    agent.receive(note, { t: 'notify', claudePid: null, cwd: PROJ, text, kind: 'requested' })
    await flush()
    assert.equal(note.sent[0]?.delivered, true, `${text} is delivered`)
    assert.equal(router.registry.list().length, 0, `${text} makes no registry entry`)
    clock.advance(1000)
  }
  assert.ok(chat.texts().some((t) => t.includes('first note')), 'the first notify reached the chat')
  assert.ok(chat.texts().some((t) => t.includes('second note')), 'the second notify reached the chat')
})

test('a topic message while the only session is closing starts a new session', async () => {
  const { chat, agent, router } = await discordWithSession(4242, { quotaRefusal: async () => null })
  const topic = topicOf(chat)
  const topicChannel = topic.slice('dc:'.length)
  agent.trusted.add(PROJ)
  const closing = router.registry.list()[0]
  router.closing.add(closing.key)
  await chat.inbound(textFrom('start again', {
    messageId: dcMsg(topicChannel, 4),
    fromId: DISCORD_OWNER,
    chat: topicChat(topic),
  }))
  await flush()
  assert.deepEqual(agent.startedSessions.map((s) => s.dir), [PROJ], 'a new session is started')
  assert.equal(agent.sent.filter((m) => m.key === closing.key).length, 0, 'nothing goes to the closing session')
})

test('a topic message with a ghost (no channel) and a connected session goes to the connected one', async () => {
  const { chat, agent, router, clock } = await discordWithSession()
  const topic = topicOf(chat)
  const topicChannel = topic.slice('dc:'.length)
  const connected = router.registry.list()[0]
  clock.advance(1000)
  // A session with no channel and no pid, the kind an old pid-less notify left behind: the most recently active one.
  router.registry.upsertFromHook(null, PROJ, clock.now(), 'notify')
  await chat.inbound(textFrom('hello there', {
    messageId: dcMsg(topicChannel, 4),
    fromId: DISCORD_OWNER,
    chat: topicChat(topic),
  }))
  await flush()
  assert.equal(agent.sent.at(-1)?.key, connected.key, 'the message goes to the connected session')
  assert.ok(!chat.texts().includes(NOT_CONNECTED), JSON.stringify(chat.texts()))
})

test('a session with a channel that is disconnected for a moment: the notice, no start', async () => {
  const { chat, agent, router } = await discordWithSession(4242, { quotaRefusal: async () => null })
  const topic = topicOf(chat)
  const topicChannel = topic.slice('dc:'.length)
  agent.trusted.add(PROJ)
  router.registry.list()[0].connected = false
  agent.sendToSession = () => false
  await chat.inbound(textFrom('are you there', {
    messageId: dcMsg(topicChannel, 4),
    fromId: DISCORD_OWNER,
    chat: topicChat(topic),
  }))
  await flush()
  assert.ok(chat.texts().includes(NOT_CONNECTED), JSON.stringify(chat.texts()))
  assert.equal(agent.startedSessions.length, 0, 'the session is kept, nothing is started')
})

test('General: a reply to a pid-less notify is not answered as "not connected" or "can\'t receive replies"', async () => {
  const { chat, agent, router } = await discordWithSession()
  for (const s of router.registry.list()) router.registry.remove(s.key)
  const note = new FakeConn()
  agent.receive(note, { t: 'notify', claudePid: null, cwd: PROJ, text: 'Own note for general.', kind: 'requested' })
  await flush()
  const sent = chat.sent.find((s) => s.text.includes('Own note for general.'))
  assert.ok(sent, 'the notify reached the chat')
  await chat.inbound(textFrom('and then?', {
    messageId: dcMsg(LOBBY_CHANNEL, 5),
    fromId: DISCORD_OWNER,
    replyToId: sent.id,
    replyToText: 'Own note for general.',
    chat: { kind: 'home', id: DISCORD_GUILD, thread: null },
  }))
  await flush()
  assert.ok(!chat.texts().some((t) => t.includes('not connected') || t.includes("can't receive replies")), JSON.stringify(chat.texts()))
  assert.equal(router.registry.list().filter((s) => !s.hasChannel).length, 0, 'no session without a channel is registered')
})

test('Registry.attributable finds the session a pid-less hook belongs to, and changes nothing', () => {
  const r = new Registry()
  assert.equal(r.attributable('/x/y'), undefined, 'an empty registry has no owner')
  assert.equal(r.list().length, 0)
  const ghost = r.upsertFromHook(null, '/x/y', 1000, 'notify')
  const found = r.attributable('/x/y')
  assert.equal(found, ghost, 'the pid-less session in the folder is found')
  assert.equal(r.attributable('/x/z'), undefined, 'another folder has none')
  assert.equal(r.list().length, 1, 'the lookup creates nothing')
  assert.equal(r.get(ghost.key)?.lastActive, 1000, 'the lookup changes no session')
})
