// Group mode through the router with fake ports (plan 2.1-2.3, ticket 22): binding, the DM hint, one topic per folder,
// output into its topic, topic messages into their session, close / reopen, the legacy rollout, join alerts and migration.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeDownload, FakeConn, HOME, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgChat, tgMsg, tgThread, tgUser } from '../src/adapters/chat/tg-ids.ts'
import type { Inbound } from '../src/brain/chat-types.ts'
import { ChatError } from '../src/brain/chat-types.ts'
import { SWEEP_MS } from '../src/router/shared.ts'
import { tmpdir } from 'node:os'
import { recordMsg } from '../src/router/send.ts'

const PROJ = `${HOME}/proj`
const GROUP = -1001234567890
const GROUP_ID = tgChat(GROUP)
const DAY = 24 * 60 * 60 * 1000
const WEEK = 7 * DAY
const GROUP_CHAT = { kind: 'home' as const, id: GROUP_ID, thread: null }
const topicChat = (threadId: number) => ({ kind: 'home' as const, id: GROUP_ID, thread: tgThread(threadId) })

// A group-mode router with one channel session in PROJ (pid 4242), its topic created.
async function groupWithSession(pid = 4242, opts: Partial<Parameters<typeof harness>[0]> = {}) {
  const h = harness({ groupId: tgChat(GROUP), ...opts })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd: PROJ })
  await flush()
  return { ...h, conn }
}

// The thread id of the topic created by the n-th createThread call (1-based).
function createdThreads(chat: { topicOps: Array<{ op: string; threadId?: number; name?: string }> }) {
  return chat.topicOps.filter((o) => o.op === 'create').map((o) => ({ threadId: o.threadId, name: o.name }))
}

test('/bind in the supergroup by the owner stores the group id and confirms in General', async () => {
  const h = harness()
  await h.router.start()
  await h.chat.inbound(textFrom('/bind', { chat: GROUP_CHAT }))

  assert.equal(h.router.groupId, GROUP_ID)
  assert.equal(h.store.groupId, GROUP_ID)
  assert.equal(h.chat.group, GROUP_ID)
  const reply = h.chat.sent.find((s) => s.text.startsWith('Bound.'))
  assert.ok(reply, 'the bind is confirmed')
  assert.equal(reply.chat, 'group')
  assert.equal(reply.opts?.thread, undefined, 'General: no thread id')
})

test('/bind from anyone but the owner does nothing', async () => {
  const h = harness()
  await h.router.start()
  await h.chat.inbound(textFrom('/bind', { chat: GROUP_CHAT, fromId: tgUser(999), from: 'stranger' }))
  assert.equal(h.router.groupId, null)
  assert.equal(h.store.groupId, null)
  assert.deepEqual(h.chat.sent, [])
})

test('group mode: a DM message gets "use the group" with the link, and is not routed', async () => {
  const { chat, agent } = await groupWithSession()
  await chat.inbound(textFrom('hello there'))

  assert.deepEqual(agent.sent, [])
  const hint = chat.sent.find((s) => s.text.startsWith('Use the group'))
  assert.ok(hint, 'the hint is sent')
  assert.equal(hint.chat, 'dm')
  assert.match(hint.text, /https:\/\/t\.me\/c\/1234567890/)
})

test('group mode: a tap in the DM is answered "Use the group"', async () => {
  const { chat } = await groupWithSession()
  await chat.callback({ pressId: 'cb1', data: 'x', message: tgMsg(5), from: OWNER })
  assert.deepEqual(chat.answers, [{ id: 'cb1', text: 'Use the group' }])
})

test('group mode: a message from another user in the group is ignored', async () => {
  const { chat, agent } = await groupWithSession()
  await chat.inbound(textFrom('let me in', { chat: topicChat(100), fromId: tgUser(999), from: 'stranger' }))
  assert.deepEqual(agent.sent, [])
  assert.deepEqual(chat.sent, [])
})

test('a session gets a topic named after its folder when it registers', async () => {
  const { chat, store } = await groupWithSession()
  assert.deepEqual(createdThreads(chat), [{ threadId: tgThread(100), name: 'proj' }])
  const saved = JSON.parse(store.topicsJson) as Array<{ threadId: string; state: string; cwd: string; sessionKey: string | null }>
  assert.equal(saved[0]?.threadId, tgThread(100))
  assert.equal(saved[0]?.state, 'open')
  assert.equal(saved[0]?.cwd, PROJ)
  assert.equal(saved[0]?.sessionKey, null, 'a folder topic keeps no session key')
})

test('a second session in the same folder shares its topic: no second topic', async () => {
  const { chat, agent } = await groupWithSession()
  agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ })
  await flush()
  assert.deepEqual(createdThreads(chat).map((t) => t.name), ['proj'])
})

test('a folder with the same basename as another gets its topic named parent/basename', async () => {
  const { chat, agent, platform } = await groupWithSession()
  const other = `${HOME}/work/proj`
  platform.dirs.add(other)
  agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: other })
  await flush()
  assert.deepEqual(createdThreads(chat).map((t) => t.name), ['proj', 'work/proj'])
})

test('two sessions in one folder registering at once make one topic', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  let release: () => void = () => {}
  h.chat.createGate = new Promise<void>((r) => (release = r))
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ })
  await flush()
  h.chat.createGate = null
  release()
  await flush()
  assert.deepEqual(createdThreads(h.chat), [{ threadId: tgThread(100), name: 'proj' }])
  assert.equal(h.router.topics.length, 1)
})

test('the folder topic stays open when its last session ends: no Telegram topic call, the record unchanged', async () => {
  const { chat, agent, platform, clock, router } = await groupWithSession()
  agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ })
  await flush()
  const before = JSON.stringify(router.topics)
  platform.dead.add(4242)
  clock.advance(60_000)
  await flush()
  platform.dead.add(4343)
  clock.advance(60_000)
  await flush()
  assert.deepEqual(chat.topicOps.filter((o) => o.op !== 'create'), [], 'no close, no reopen, no delete')
  assert.equal(JSON.stringify(router.topics), before)
  assert.equal(router.topics[0]?.state, 'open')
})

test('two register messages for one session before its topic exists make one topic', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const a = new FakeConn()
  const b = new FakeConn()
  h.agent.receive(a, { t: 'register', claudePid: 4242, cwd: PROJ })
  h.agent.receive(b, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  assert.deepEqual(createdThreads(h.chat).map((t) => t.name), ['proj'])
})

test('a session reply goes into its topic (with the thread id), not General', async () => {
  const { chat, agent, conn } = await groupWithSession()
  agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'Tests pass.', kind: 'response' })
  await flush()
  const sent = chat.sent.find((s) => s.text.includes('Tests pass.'))
  assert.ok(sent)
  assert.equal(sent.chat, 'group')
  assert.equal(sent.opts?.thread, tgThread(100))
})

test('a file sent by a session goes into its topic', async () => {
  const { chat, agent, conn, platform } = await groupWithSession()
  platform.files.set(`${PROJ}/out.txt`, { isFile: true, size: 10 })
  platform.dirs.add(PROJ)
  agent.receive(conn, { t: 'reply', reqId: 'r2', text: '', files: [`${PROJ}/out.txt`], kind: 'response' })
  await flush()
  const file = chat.files.find((f) => f.path.endsWith('out.txt'))
  assert.ok(file, 'the file is sent')
  assert.equal(file.target?.thread, tgThread(100))
  assert.equal(file.chat, 'group')
})

test('a session reply never attaches the legacy secrets file', async () => {
  const { chat, agent, conn, platform } = await groupWithSession()
  platform.files.set(`${HOME}/.config/tg-bridge.env`, { isFile: true, size: 10 })
  agent.receive(conn, { t: 'reply', reqId: 'r3', text: '', files: [`${HOME}/.config/tg-bridge.env`], kind: 'response' })
  await flush()
  assert.equal(chat.files.find((f) => f.path.endsWith('tg-bridge.env')), undefined)
})

const STATE = `${HOME}/.local/state/stolik`
const INBOX = `${HOME}/.cache/stolik/inbox`

test('a state folder reached through a symlink is refused', async () => {
  const LINK = `${HOME}/state-link`
  const { chat, agent, conn, platform } = await groupWithSession(4242, { stateDir: LINK, inboxDir: INBOX })
  platform.links.set(LINK, STATE)
  platform.dirs.add(STATE)
  platform.files.set(`${STATE}/shot.png`, { isFile: true, size: 10 })
  agent.receive(conn, { t: 'reply', reqId: 'r4', text: '', files: [`${STATE}/shot.png`], kind: 'response' })
  await flush()
  assert.equal(chat.files.find((f) => f.path.endsWith('shot.png')), undefined)
})

test('a credential folder that is a link: a file given by the folder it points to is refused', async () => {
  const { chat, agent, conn, platform } = await groupWithSession(4242, { stateDir: STATE, inboxDir: INBOX })
  platform.links.set(`${HOME}/.ssh`, '/data/keys')
  platform.links.set(`${HOME}/.claude.json`, '/data/claude-state.json')
  platform.dirs.add('/data/keys')
  for (const f of ['/data/keys/config', '/DATA/keys/config', '/data/claude-state.json']) platform.files.set(f, { isFile: true, size: 10 })
  for (const f of ['/data/keys/config', '/DATA/keys/config', `${HOME}/.ssh/config`, '/data/claude-state.json']) {
    agent.receive(conn, { t: 'reply', reqId: `k-${f}`, text: '', files: [f], kind: 'response' })
    await flush()
    assert.equal(chat.files.length, 0, `${f} is refused`)
  }
})

test('an attachment in a symlinked inbox passes', async () => {
  const LINK = `${HOME}/inbox-link`
  const REAL_INBOX = `${STATE}/inbox`
  const { chat, agent, conn, platform } = await groupWithSession(4242, { stateDir: STATE, inboxDir: LINK })
  platform.links.set(LINK, REAL_INBOX)
  platform.dirs.add(STATE)
  platform.dirs.add(REAL_INBOX)
  platform.files.set(`${REAL_INBOX}/12_photo.jpg`, { isFile: true, size: 10 })
  agent.receive(conn, { t: 'reply', reqId: 'r5', text: '', files: [`${LINK}/12_photo.jpg`], kind: 'response' })
  await flush()
  assert.ok(chat.files.find((f) => f.path.endsWith('12_photo.jpg')), 'the attachment is sent')
})

test('a reply with a file from the state folder is refused, and one with a received attachment is sent', async () => {
  const { chat, agent, conn, platform } = await groupWithSession(4242, { stateDir: STATE, inboxDir: INBOX })
  platform.dirs.add(STATE)
  platform.dirs.add(INBOX)
  platform.files.set(`${STATE}/digest.json`, { isFile: true, size: 10 })
  platform.files.set(`${INBOX}/12_photo.jpg`, { isFile: true, size: 10 })
  agent.receive(conn, { t: 'reply', reqId: 'r6', text: '', files: [`${STATE}/digest.json`], kind: 'response' })
  await flush()
  assert.equal(chat.files.find((f) => f.path.endsWith('digest.json')), undefined, 'the state file is refused')
  agent.receive(conn, { t: 'reply', reqId: 'r7', text: '', files: [`${INBOX}/12_photo.jpg`], kind: 'response' })
  await flush()
  assert.ok(chat.files.find((f) => f.path.endsWith('12_photo.jpg')), 'the attachment is sent')
})

test('outboundFiles strict: a file in the session folder, the attachments folder or the temp folder is sent; others are refused', async () => {
  const { chat, agent, conn, platform } = await groupWithSession(4242, { outboundFiles: 'strict', stateDir: STATE, inboxDir: INBOX })
  const temp = `${tmpdir()}/strict-shot.png`
  platform.files.set(`${PROJ}/out.txt`, { isFile: true, size: 10 })
  platform.files.set(`${INBOX}/12_photo.jpg`, { isFile: true, size: 10 })
  platform.files.set(temp, { isFile: true, size: 10 })
  platform.files.set('/srv/notes.txt', { isFile: true, size: 10 })
  platform.links.set(`${PROJ}/linked.txt`, '/srv/notes.txt')
  for (const [reqId, f] of [['s1', `${PROJ}/out.txt`], ['s2', `${INBOX}/12_photo.jpg`], ['s3', temp]] as const) {
    agent.receive(conn, { t: 'reply', reqId, text: '', files: [f], kind: 'response' })
    await flush()
    assert.ok(chat.files.find((x) => x.path === f), `${f} is sent`)
  }
  for (const [reqId, f] of [['s4', '/srv/notes.txt'], ['s5', `${PROJ}/linked.txt`]] as const) {
    conn.sent.length = 0
    agent.receive(conn, { t: 'reply', reqId, text: '', files: [f], kind: 'response' })
    await flush()
    assert.equal(chat.files.find((x) => x.path === '/srv/notes.txt'), undefined, `${f} is refused`)
    const reply = conn.sent.find((m) => m.reqId === reqId)
    assert.equal(reply?.ok, false)
    assert.match(String(reply?.error), /outboundFiles/)
  }
})

test('outboundFiles strict: a folder that holds home, or a sender without a process, gives no session folder', async () => {
  const { chat, agent, platform } = await groupWithSession(4242, { outboundFiles: 'strict', stateDir: STATE, inboxDir: INBOX })
  platform.files.set(`${PROJ}/out.txt`, { isFile: true, size: 10 })
  for (const [pid, cwd] of [[5001, '/'], [5002, HOME]] as const) {
    platform.dirs.add(cwd)
    const conn = new FakeConn()
    agent.receive(conn, { t: 'register', claudePid: pid, cwd })
    await flush()
    agent.receive(conn, { t: 'reply', reqId: `h${pid}`, text: '', files: [`${PROJ}/out.txt`], kind: 'response' })
    await flush()
    assert.match(String(conn.sent.find((m) => m.reqId === `h${pid}`)?.error), /no session folder is known/, cwd)
  }
  const conn = new FakeConn()
  platform.dirs.add('/srv')
  platform.files.set('/srv/notes.txt', { isFile: true, size: 10 })
  agent.receive(conn, { t: 'notify', claudePid: null, cwd: '/srv', text: 'x', files: ['/srv/notes.txt'], kind: 'requested' })
  await flush()
  assert.equal(chat.files.length, 0)
})

test('outboundFiles denylist (default): a file outside the session folder is still sent', async () => {
  const { chat, agent, conn, platform } = await groupWithSession(4242, { stateDir: STATE, inboxDir: INBOX })
  platform.files.set('/srv/notes.txt', { isFile: true, size: 10 })
  agent.receive(conn, { t: 'reply', reqId: 's6', text: '', files: ['/srv/notes.txt'], kind: 'response' })
  await flush()
  assert.ok(chat.files.find((x) => x.path === '/srv/notes.txt'))
})

test('a permission prompt goes into the session topic', async () => {
  const { chat, platform, agent, conn } = await groupWithSession()
  platform.away = true
  agent.receive(conn, { t: 'permission_request', request_id: 'abcde', tool_name: 'Bash', description: 'run', input_preview: 'ls' })
  await flush()
  const prompt = chat.sent.find((s) => s.opts?.perm?.requestId === 'abcde')
  assert.ok(prompt, 'the prompt is sent')
  assert.equal(prompt.opts?.thread, tgThread(100))
  assert.equal(prompt.chat, 'group')
})

test('a message in a session topic goes to that session as it is: no prefix, no command', async () => {
  const { chat, agent, store } = await groupWithSession()
  await chat.inbound(textFrom('note: keep this', { chat: topicChat(100) }))
  await chat.inbound(textFrom('/list', { chat: topicChat(100), messageId: tgMsg(11) }))

  assert.deepEqual(agent.sent.map((m) => m.content), ['note: keep this', '/list'])
  assert.deepEqual(store.notes, [], 'a note-looking message in a topic is not saved')
  assert.deepEqual(chat.sent.filter((s) => s.text.includes('Pick a session')), [])
})

test('a message in General (group mode) keeps today\'s routing: commands still run there', async () => {
  const { chat, agent } = await groupWithSession()
  await chat.inbound(textFrom('/list', { chat: GROUP_CHAT, messageId: tgMsg(12) }))
  assert.deepEqual(agent.sent, [])
  const list = chat.sent.find((s) => s.text.includes('proj'))
  assert.ok(list, 'the session list is sent')
  assert.equal(list.chat, 'group')
  assert.equal(list.opts?.thread, undefined)
})

test('a session ends: its topic stays open; a message in it then says how to start one, in that topic', async () => {
  const { chat, platform, clock, agent } = await groupWithSession()
  platform.dead.add(4242)
  clock.advance(60_000)
  await flush()
  assert.deepEqual(chat.topicOps.filter((o) => o.op !== 'create'), [])

  await chat.inbound(textFrom('still there?', { chat: topicChat(100) }))
  assert.deepEqual(agent.sent, [])
  const note = chat.sent.find((s) => s.text.startsWith('No live session in this folder'))
  assert.ok(note)
  assert.equal(note.opts?.thread, tgThread(100))
})

test('a folder topic is never closed or deleted: 7 days later the next session uses the same topic, with no new topic', async () => {
  const { chat, platform, clock, store, agent } = await groupWithSession()
  platform.dead.add(4242)
  clock.advance(60_000)
  await flush()

  clock.advance(WEEK + DAY)
  await flush()
  assert.deepEqual(chat.topicOps.filter((o) => o.op !== 'create'), [], 'no close, reopen or delete')
  const saved = JSON.parse(store.topicsJson) as Array<{ state: string; deleteAt: number | null }>
  assert.equal(saved[0]?.state, 'open')
  assert.equal(saved[0]?.deleteAt, null)

  agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ })
  await flush()
  assert.deepEqual(chat.topicOps.filter((o) => o.op !== 'create'), [], 'the topic is used as it is')
  assert.equal(createdThreads(chat).length, 1, 'no second topic')
})

test('/resume of a transcript uses its folder topic: no reopen, no new topic', async () => {
  const { chat, platform, clock, agent, conn } = await groupWithSession()
  const sid = '11111111-2222-4333-8444-555555555555'
  const transcript = `${HOME}/t.jsonl`
  agent.receive(conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: { session_id: sid } })
  await flush()
  platform.dead.add(4242)
  clock.advance(60_000)
  await flush()

  // /resume lists the ended transcript; tapping it starts `claude --resume` for it in the same folder.
  agent.transcripts = [{ id: sid, path: transcript, cwd: PROJ, title: 'Fix the parser', mtime: clock.now() - 60_000, entrypoint: 'cli' }]
  platform.files.set(transcript, { isFile: true, size: 1 })
  agent.trusted.add(PROJ)
  await chat.inbound(textFrom('/resume', { chat: GROUP_CHAT }))
  const list = chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the resume list is sent')
  const data = String(list.opts?.rows?.[0]?.[0]?.data)
  await chat.callback({ pressId: 'cbR', data, message: list.id, from: OWNER, chat: GROUP_CHAT })
  await flush()
  assert.deepEqual(agent.startedSessions.map((x) => x.extra), [['--resume', sid]])

  // The resumed process registers: its folder's topic is the one it uses.
  const newConn = new FakeConn()
  agent.receive(newConn, { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: agent.spawnTokens[0] })
  await flush()
  assert.deepEqual(chat.topicOps.filter((o) => o.op !== 'create'), [])
  assert.equal(createdThreads(chat).length, 1, 'no second topic was created')
})

test('a stranger join raises one alert in General (the adapter already left the owner and bots out)', async () => {
  const { chat } = await groupWithSession()
  await chat.chatEvent({ type: 'stranger-joined', chat: GROUP_ID, label: 'stranger' })
  const alerts = chat.sent.filter((s) => s.text.startsWith('A new member joined'))
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0]?.chat, 'group')
  assert.equal(alerts[0]?.opts?.thread, undefined)
})

test('a group migration moves the stored id and the adapter\'s target', async () => {
  const { chat, store, router } = await groupWithSession()
  await chat.chatEvent({ type: 'home-moved', from: GROUP_ID, to: tgChat(-1009999999999) })
  assert.equal(router.groupId, tgChat(-1009999999999))
  assert.equal(store.groupId, tgChat(-1009999999999))
  assert.equal(chat.group, tgChat(-1009999999999))
})

test('when topic creation fails, the session still works: its output goes to General', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.chat.failTopicOps.add('create')
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'Done.', kind: 'response' })
  await flush()
  const sent = h.chat.sent.find((s) => s.text.includes('Done.'))
  assert.ok(sent)
  assert.equal(sent.opts?.thread, undefined)
  assert.equal(h.router.topics.length, 0)
  assert.ok(h.logger.lines.some((l) => l.includes('not created')))
})

test('topics survive a restart: the group and the topic records are read back', async () => {
  const first = await groupWithSession()
  // The group was bound with /bind (stored), not set in the config.
  const second = harness()
  second.store.groupId = tgChat(GROUP)
  second.store.topicsJson = first.store.topicsJson
  await second.router.start()
  assert.equal(second.router.groupId, GROUP_ID)
  assert.equal(second.chat.group, GROUP_ID)
  assert.deepEqual(second.router.topics.map((t) => [t.threadId, t.name]), [[tgThread(100), 'proj']])
})

test('the stored group id wins over the start-up config value', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.groupId = tgChat(-1005555555555)
  await h.router.start()
  assert.equal(h.router.groupId, tgChat(-1005555555555))
})

test('a message in a topic that is not a folder topic says so, in that topic', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  const msg: Inbound = textFrom('hi', { chat: topicChat(555) })
  await h.chat.inbound(msg)
  const note = h.chat.sent.find((s) => s.text.startsWith('This topic has no folder'))
  assert.ok(note)
  assert.equal(note.opts?.thread, tgThread(555))
})

test('DM mode is unchanged: no group, no topics, sends carry no thread', async () => {
  const h = harness()
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'Hello.', kind: 'response' })
  await flush()
  assert.deepEqual(h.chat.topicOps, [])
  const sent = h.chat.sent.find((s) => s.text.includes('Hello.'))
  assert.equal(sent?.chat, 'dm')
  assert.equal(sent?.opts?.thread, undefined)
})

// Review finding 6: a session that died while the router was down leaves its topic open. After start-up and a
// reconnect grace (2 minutes), the open topics whose session is not live are closed.
// A router started over a store holding one folder topic record in the given state.
async function startOver(state: string, record: Record<string, unknown> = {}) {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 100, name: 'proj', project: 'proj', cwd: PROJ, sessionKey: null, backendSessionId: null, state, endedAt: 1, deleteAt: null, ...record },
  ])
  return h
}

test('at start, a closed folder topic left by an older build is reopened once and stored open', async () => {
  const h = await startOver('closed')
  await h.router.start()
  await flush()
  assert.deepEqual(h.chat.topicOps, [{ op: 'reopen', threadId: tgThread(100) }])
  const saved = JSON.parse(h.store.topicsJson) as Array<{ state: string; endedAt: number | null }>
  assert.equal(saved[0]?.state, 'open')
  assert.equal(saved[0]?.endedAt, null)

  // A later start reopens nothing: the record is open now.
  const again = harness({ groupId: tgChat(GROUP) })
  again.store.topicsJson = h.store.topicsJson
  await again.router.start()
  await flush()
  assert.deepEqual(again.chat.topicOps, [])
})

test('at start, a closed folder topic that Telegram says is already open is stored open, with no failure logged', async () => {
  const h = await startOver('closed')
  h.chat.topicErrors.set('reopen', 'TOPIC_NOT_MODIFIED')
  await h.router.start()
  await flush()
  assert.equal((JSON.parse(h.store.topicsJson) as Array<{ state: string }>)[0]?.state, 'open')
  assert.ok(!h.logger.lines.some((l) => l.includes('not reopened')))
})

test('at start, a closed folder topic that Telegram says is gone is stored deleted, and the next session makes a new one', async () => {
  const h = await startOver('closed')
  h.chat.topicErrors.set('reopen', 'message thread not found')
  await h.router.start()
  await flush()
  assert.equal((JSON.parse(h.store.topicsJson) as Array<{ state: string }>)[0]?.state, 'deleted')

  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  assert.equal(createdThreads(h.chat).length, 1, 'a new topic for the folder')
})

test('at start, a closed folder topic whose reopen fails for another reason is logged and stored open, not retried', async () => {
  const h = await startOver('closed')
  h.chat.failTopicOps.add('reopen')
  await h.router.start()
  await flush()
  assert.ok(h.logger.lines.some((l) => l.includes('not reopened')), 'the failure is logged')
  assert.equal((JSON.parse(h.store.topicsJson) as Array<{ state: string }>)[0]?.state, 'open')
})

test('at start, a legacy closed record (no cwd) is left as it is: no reopen call', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 60, name: 'old', project: 'old', cwd: null, sessionKey: null, backendSessionId: null, state: 'closed', endedAt: 1, deleteAt: null },
  ])
  await h.router.start()
  await flush()
  assert.deepEqual(h.chat.topicOps, [])
  assert.equal((JSON.parse(h.store.topicsJson) as Array<{ state: string }>)[0]?.state, 'closed')
})

test('after the start-up delay, a folder topic named parent/basename is renamed once no record holds the basename', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 50, name: 'projects/proga', project: 'proga', cwd: `${HOME}/projects/proga`, sessionKey: null, backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
  ])
  await h.router.start()
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op === 'edit'), [], 'not at once')
  h.clock.advance(2 * 60_000)
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op === 'edit'), [{ op: 'edit', threadId: tgThread(50), name: 'proga' }])
  assert.equal(h.router.topics.find((r) => r.threadId === tgThread(50))?.name, 'proga')
})

test('after the start-up delay, a failed rename keeps the old name, and the failure is logged', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 50, name: 'projects/proga', project: 'proga', cwd: `${HOME}/projects/proga`, sessionKey: null, backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
  ])
  h.chat.failTopicOps.add('edit')
  await h.router.start()
  h.clock.advance(2 * 60_000)
  await flush()
  assert.equal(h.router.topics.find((r) => r.threadId === tgThread(50))?.name, 'projects/proga', 'the record keeps the old name')
  assert.ok(h.logger.lines.some((l) => l.includes('topic projects/proga not renamed to proga')), 'the failure is logged')
})

// ---------- ticket 22: folder routing, /new, the rollout ----------

// The live session with this pid.
function sessionOf(router: { registry: { list(): Array<{ pid: number | null }> } }, pid: number) {
  const s = router.registry.list().find((x) => x.pid === pid)
  if (!s) throw new Error(`no session ${pid}`)
  return s as typeof s & { key: number | string; name: string; cwd: string; lastActive: number }
}

// Records that session `s` wrote message `messageId` into topic 100 (what its reply would record).
function wrote(router: { msgMap: { record(id: MessageId, e: { key: unknown; name: string; cwd: string; thread?: ThreadId | null }): void } }, s: { key: unknown; name: string; cwd: string }, messageId: number): void {
  router.msgMap.record(tgMsg(messageId), { key: s.key, name: s.name, cwd: s.cwd, thread: tgThread(100) })
}

// Three sessions in PROJ (pids 4242, 4343, 4545) with their folder topic 100.
async function folderWithThree() {
  const h = await groupWithSession()
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4343, cwd: PROJ })
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4545, cwd: PROJ })
  await flush()
  return h
}

test('a plain message in a folder topic goes to the session that wrote last before it', async () => {
  const h = await folderWithThree()
  const a = sessionOf(h.router, 4242)
  const b = sessionOf(h.router, 4343)
  wrote(h.router, a, 50)
  wrote(h.router, b, 60)
  await h.chat.inbound(textFrom('next step?', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.deepEqual(h.agent.sent.map((x) => x.key), [b.key])
})

test('a session message posted after the user message does not take it (the race case)', async () => {
  const h = await folderWithThree()
  const a = sessionOf(h.router, 4242)
  const b = sessionOf(h.router, 4343)
  wrote(h.router, a, 50)
  wrote(h.router, b, 80) // written after the user's message (70), while it was being handled
  await h.chat.inbound(textFrom('next step?', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.deepEqual(h.agent.sent.map((x) => x.key), [a.key])
})

test('a swipe-reply in a folder topic goes to the session it replies to', async () => {
  const h = await folderWithThree()
  const a = sessionOf(h.router, 4242)
  const b = sessionOf(h.router, 4343)
  wrote(h.router, a, 50)
  wrote(h.router, b, 60)
  await h.chat.inbound(textFrom('and you?', { messageId: tgMsg(70), replyToId: tgMsg(50), chat: topicChat(100) }))
  assert.deepEqual(h.agent.sent.map((x) => x.key), [a.key])
})

test('when the last writer has ended, the message goes to the most recently active live session of the folder', async () => {
  const h = await folderWithThree()
  const a = sessionOf(h.router, 4242)
  const b = sessionOf(h.router, 4343)
  const c = sessionOf(h.router, 4545)
  wrote(h.router, b, 60)
  h.router.registry.remove(b.key)
  a.lastActive = 1000
  c.lastActive = 2000
  await h.chat.inbound(textFrom('still there?', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.deepEqual(h.agent.sent.map((x) => x.key), [c.key])
})

test('a folder topic with no live session says how to start one, in that topic', async () => {
  const h = await groupWithSession()
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('hi', { chat: topicChat(100) }))
  const note = h.chat.sent.find((s) => s.text.startsWith('No live session in this folder'))
  assert.ok(note)
  assert.ok(note.text.includes('/new'))
  assert.equal(note.opts?.thread, tgThread(100))
  assert.deepEqual(h.agent.sent, [])
})

test('/new in a folder topic starts a session in the folder, with the text as its first message', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  await h.chat.inbound(textFrom('/new hi there', { messageId: tgMsg(90), chat: topicChat(100) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 1)
  assert.equal(h.agent.startedSessions[0]?.dir, PROJ)
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['hi there'])
  assert.deepEqual(h.agent.sent, [], '/new is not delivered to a session')
})

test('/new alone in a folder topic starts an empty session', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(91), chat: topicChat(100) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 1)
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), [''])
})

test('after a bare /new, a plain message while the new session is still starting joins its queue, not the old session', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  await h.chat.inbound(textFrom('next step', { messageId: tgMsg(70), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent, [], 'the old session gets nothing')
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['', 'next step'])

  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  const fresh = sessionOf(h.router, 5151)
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key], 'delivered to the new session on connect')
  assert.equal(h.agent.sent[0]?.content, 'next step')
})

// A bare /new in topic 100 of the old session's folder, the new session registered (pid 5151) and silent.
async function registeredNewAfterBareNew() {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  return { h, old, fresh: sessionOf(h.router, 5151) }
}

test('after a bare /new and its registration, plain messages go to the new session while it is silent, and the entry stays', async () => {
  const { h, old, fresh } = await registeredNewAfterBareNew()
  await h.chat.inbound(textFrom('first for new', { messageId: tgMsg(70), chat: topicChat(100) }))
  await h.chat.inbound(textFrom('second for new', { messageId: tgMsg(71), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key, fresh.key], 'both go to the new session, not the old one')
  assert.ok(h.router.topicNext.has(tgThread(100)), 'the entry stays until the new session writes in the topic')
})

test('once the new session has written in the topic, the entry is dropped and the last writer gets the next plain message', async () => {
  const { h, old, fresh } = await registeredNewAfterBareNew()
  await h.chat.inbound(textFrom('first for new', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key], 'the new session, not the old one')

  // The new session writes (recorded in the topic); the old one writes after it. Normal routing: the old one gets the next message.
  recordMsg(h.router, fresh, tgMsg(75), tgThread(100))
  assert.equal(h.router.topicNext.has(tgThread(100)), false, 'the entry is dropped by the new session\'s first recorded message')
  wrote(h.router, old, 76)
  await h.chat.inbound(textFrom('second', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key, old.key])
})

test('a recorded message of the old session does not drop the entry of the new one', async () => {
  const { h, old, fresh } = await registeredNewAfterBareNew()
  recordMsg(h.router, old, tgMsg(65), tgThread(100))
  assert.ok(h.router.topicNext.has(tgThread(100)), 'only the new session\'s own message ends the entry')
  await h.chat.inbound(textFrom('still new', { messageId: tgMsg(70), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key])
})

test('a photo without caption after a /new with text reaches the new session with its image', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  Object.assign(h.chat, { download: writeDownload })
  await h.chat.inbound(textFrom('/new hi', { messageId: tgMsg(60), chat: topicChat(100) }))
  assert.ok(h.router.topicNext.has(tgThread(100)), 'the entry is set by /new with text too')
  await h.chat.inbound({ ...textFrom('', { messageId: tgMsg(70), chat: topicChat(100) }), kind: 'photo', fileRef: 'ph1' })
  await flush()
  assert.deepEqual(h.agent.sent, [], 'the old session gets nothing')
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['hi', ''])

  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  const fresh = sessionOf(h.router, 5151)
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key, fresh.key], 'the text and the photo are delivered to the new session')
  assert.equal(h.agent.sent[0]?.content, 'hi')
  assert.ok(typeof h.agent.sent[1]?.meta.image_path === 'string', 'the photo reaches the session with its image_path')
})

test('/new with text keeps the entry: a plain message while the new session starts joins its queue, then goes to it', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new hi', { messageId: tgMsg(60), chat: topicChat(100) }))
  await h.chat.inbound(textFrom('next', { messageId: tgMsg(70), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent, [], 'the old session gets nothing')
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['hi', 'next'])

  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  const fresh = sessionOf(h.router, 5151)
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key, fresh.key], 'the queue is delivered to the new session')
  await h.chat.inbound(textFrom('after connect', { messageId: tgMsg(75), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key, fresh.key, fresh.key], 'and so is a later plain message, until it writes')
  assert.ok(h.router.topicNext.has(tgThread(100)))
})

test('a plain message while the new start is still inside startSession (before spawnFor returns) joins the new queue', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  // Hold the tmux start on a gate: spawnFor is then still awaiting startSession when the next message arrives.
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => { release = r })
  const startSession = h.agent.startSession.bind(h.agent)
  h.agent.startSession = async (...args) => {
    await gate
    return startSession(...args)
  }
  const starting = h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 0, 'the tmux start is still pending')
  assert.ok(h.router.spawns.get(PROJ), 'the queue exists before the start returns')

  await h.chat.inbound(textFrom('next step', { messageId: tgMsg(70), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent, [], 'the old session gets nothing')
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['', 'next step'])

  release()
  await starting
  await flush()
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  const fresh = sessionOf(h.router, 5151)
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key], 'delivered to the new session on connect')
  assert.equal(h.agent.sent[0]?.content, 'next step')
})

test('a swipe-reply to an old-session message after a bare /new still goes to the old session', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  await h.chat.inbound(textFrom('and you?', { messageId: tgMsg(70), replyToId: tgMsg(50), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [old.key])
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), [''], 'the swipe-reply did not join the new start')
  assert.ok(h.router.topicNext.has(tgThread(100)), 'the entry is kept for the next plain message')
})

test('two sends into a gone folder topic make one new topic for the folder', async () => {
  const { chat, agent, conn } = await groupWithSession()
  chat.goneThreads.add(tgThread(100))
  agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'one', kind: 'response' })
  agent.receive(conn, { t: 'reply', reqId: 'r2', text: 'two', kind: 'response' })
  await flush()
  assert.equal(chat.topicOps.filter((o) => o.op === 'create').length, 2, 'the original, then one replacement')
  assert.equal(chat.sent.filter((s) => s.text.endsWith('one') || s.text.endsWith('two')).length, 2, 'both sent, into the new topic')
})

test('at start, a folder topic keeps parent/basename while a legacy record still holds the basename: no rename', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 77, name: 'proga', project: 'proga', sessionKey: '1:x', backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
    { threadId: 50, name: 'projects/proga', project: 'proga', cwd: `${HOME}/projects/proga`, sessionKey: null, backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
  ])
  await h.router.start()
  await flush()
  // Legacy records are kept, so their name stays taken and the folder topic keeps its parent/basename.
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op === 'edit'), [])
  assert.equal(h.router.topics.find((r) => r.threadId === tgThread(50))?.name, 'projects/proga')
})

test('no sweep deletes a topic: a legacy closed record stays, and the periodic sweep sends Telegram no topic call', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 60, name: 'old', project: 'old', cwd: null, sessionKey: null, backendSessionId: null, state: 'closed', endedAt: 1, deleteAt: 2 },
  ])
  await h.router.start()
  await flush()
  h.clock.advance(30 * DAY)
  h.clock.advance(SWEEP_MS)
  await flush()
  assert.equal(h.router.topics.find((r) => r.threadId === tgThread(60))?.state, 'closed')
  assert.deepEqual(h.chat.topicOps, [], 'no topic call at all')
})

test('at start, two folders with the same basename keep basename and parent/basename, with no rename', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  h.store.topicsJson = JSON.stringify([
    { threadId: 50, name: 'proj', project: 'proj', cwd: `${HOME}/proj`, sessionKey: null, backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
    { threadId: 51, name: 'work/proj', project: 'proj', cwd: `${HOME}/work/proj`, sessionKey: null, backendSessionId: null, state: 'open', endedAt: null, deleteAt: null },
  ])
  await h.router.start()
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op === 'edit'), [])
  assert.deepEqual(h.router.topics.map((t) => t.name), ['proj', 'work/proj'])
})

// ---------- startWhenNoSession in a folder topic ----------

const NO_LIVE = 'No live session in this folder. Send /new to start one (/new <text> to start it with a message).'

test('a topic with no live session: a message starts a session in the topic folder, quota permitting, with the message as first prompt', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => null })
  h.agent.trusted.add(PROJ)
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.startedSessions, [{ project: 'proj', dir: PROJ, extra: [] }])
  assert.deepEqual(h.router.spawns.get(PROJ)?.items.map((i) => i.content), ['start the parser plan'])
  assert.equal(h.chat.sent.filter((s) => s.text.startsWith('No live session')).length, 0, 'no note')
  assert.equal(h.audit.events.filter((e) => e.event === 'topic_start').length, 1)
})

test('a topic with no live session and the quota refused: the note says why, and nothing starts', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => 'weekly quota at 99%' })
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100) }))
  assert.deepEqual(h.agent.startedSessions, [])
  const note = h.chat.sent.find((s) => s.text === `${NO_LIVE} (not started by itself: weekly quota at 99%)`)
  assert.ok(note, 'the note with the reason')
  assert.equal(note.opts?.thread, tgThread(100))
})

// The session a topic starts with the message: its first prompt, once the new session has connected.
async function startedPrompt(h: Awaited<ReturnType<typeof groupWithSession>>): Promise<string | undefined> {
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  h.clock.advance(1000)
  await flush()
  return h.agent.sent.at(-1)?.content
}

test('a topic with no live session: a reply starts a session whose first prompt quotes the replied-to text', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => null })
  h.agent.trusted.add(PROJ)
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100), replyToId: tgMsg(5), replyToText: 'Use zod here' }))
  await flush()
  assert.deepEqual(h.agent.startedSessions, [{ project: 'proj', dir: PROJ, extra: [] }])
  assert.equal(await startedPrompt(h), '[reply to #5: "Use zod here"]\nstart the parser plan')
})

test('a topic with no live session: a partial quote starts a session with one "quoting" line, not two', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => null })
  h.agent.trusted.add(PROJ)
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100), replyToId: tgMsg(5), replyToText: 'zod', replyQuoted: true }))
  await flush()
  const prompt = await startedPrompt(h)
  assert.equal(prompt, '[reply to #5, quoting: "zod"]\nstart the parser plan')
  assert.equal(prompt?.split('[reply to').length, 2, 'exactly one quote')
})

test('a topic with no live session: a plain message starts a session with no quote', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => null })
  h.agent.trusted.add(PROJ)
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.startedSessions, [{ project: 'proj', dir: PROJ, extra: [] }])
  assert.equal(await startedPrompt(h), 'start the parser plan')
})

test('a topic with no live session: a reply to a message with no text (media) starts without a quote', async () => {
  const h = await groupWithSession(4242, { quotaRefusal: async () => null })
  h.agent.trusted.add(PROJ)
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100), replyToId: tgMsg(5), replyToText: null, replyQuoted: false }))
  await flush()
  assert.deepEqual(h.agent.startedSessions, [{ project: 'proj', dir: PROJ, extra: [] }])
  assert.equal(await startedPrompt(h), 'start the parser plan')
})

test('a topic with no live session and startWhenNoSession off: the note only, as before', async () => {
  const h = await groupWithSession(4242, { startWhenNoSession: false, quotaRefusal: async () => null })
  for (const s of h.router.registry.list()) h.router.registry.remove(s.key)
  await h.chat.inbound(textFrom('start the parser plan', { chat: topicChat(100) }))
  assert.deepEqual(h.agent.startedSessions, [])
  assert.ok(h.chat.sent.some((s) => s.text === NO_LIVE))
})

test('/close in a topic right after a bare /new closes the new session, not the topic\'s old one', async () => {
  const { h, fresh } = await registeredNewAfterBareNew()
  const stopped: string[] = []
  h.router.stopSession = async (name) => { stopped.push(name); return true }
  await h.chat.inbound(textFrom('/close', { messageId: tgMsg(74), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(stopped, [h.router.tmuxBySession.get(fresh.key)], 'the new session is closed')
  assert.deepEqual(h.platform.signals.filter((x) => x.pid === 4242), [], 'the old session is not')
})

test('/close in a topic while the session its /new started is still starting says so and closes nothing', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  await h.chat.inbound(textFrom('/close', { messageId: tgMsg(61), chat: topicChat(100) }))
  await flush()
  assert.ok(h.chat.sent.some((m) => m.text === "proj is still starting; try again in a moment."), 'says it is still starting')
  assert.deepEqual(h.platform.signals.filter((x) => x.pid === 4242), [], 'the old session is not closed')
})

test('a second bare /new while the first still starts keeps the entry on the same queue', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  const first = h.router.topicNext.get(tgThread(100))?.q
  assert.ok(first, 'the first /new sets the entry')
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.equal(h.router.topicNext.get(tgThread(100))?.q, first, 'the entry still points at the queue the first /new made')
  await h.chat.inbound(textFrom('next step', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent, [], 'the old session gets nothing')
})

test('a /new refused after the new session registered keeps the entry: a plain message then reaches the new session', async () => {
  const h = await groupWithSession()
  h.agent.trusted.add(PROJ)
  const old = sessionOf(h.router, 4242)
  wrote(h.router, old, 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  const fresh = sessionOf(h.router, 5151)
  h.agent.trusted.delete(PROJ)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(70), chat: topicChat(100) }))
  assert.ok(h.router.topicNext.has(tgThread(100)), 'the refused /new keeps the entry')
  h.agent.sent.length = 0
  await h.chat.inbound(textFrom('plain', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key], 'the plain message reaches the new session')
})

// The new session of a bare /new, registered: its entry stays until its own first message.
async function registeredNewForTopic(h: Awaited<ReturnType<typeof groupWithSession>>) {
  h.agent.trusted.add(PROJ)
  wrote(h.router, sessionOf(h.router, 4242), 50)
  await h.chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topicChat(100) }))
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  h.clock.advance(1000)
  await flush()
  h.agent.sent.length = 0
  return { fresh: sessionOf(h.router, 5151), conn }
}

test('a plain message in the topic finds the new session by its spawn token, even without its tmux entry', async () => {
  const h = await groupWithSession()
  const { fresh } = await registeredNewForTopic(h)
  h.router.tmuxBySession.delete(fresh.key)
  await h.chat.inbound(textFrom('plain', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [fresh.key])
})

test('a plain message in the topic is not delivered to a new session whose folder is not the topic\'s', async () => {
  const h = await groupWithSession()
  const { fresh } = await registeredNewForTopic(h)
  fresh.cwd = '/elsewhere'
  await h.chat.inbound(textFrom('plain', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.ok(!h.agent.sent.some((x) => x.key === fresh.key), 'the session of another folder gets nothing')
})

test('a plain message in the topic is not delivered to a new session that is closing', async () => {
  const h = await groupWithSession()
  const { fresh } = await registeredNewForTopic(h)
  h.router.closing.add(fresh.key)
  await h.chat.inbound(textFrom('plain', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.ok(!h.agent.sent.some((x) => x.key === fresh.key), 'the closing session gets nothing')
})

test('a bare /close in the topic drops the topic\'s entry', async () => {
  const h = await groupWithSession()
  await registeredNewForTopic(h)
  await h.chat.inbound(textFrom('/close', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.ok(!h.router.topicNext.has(tgThread(100)), 'the entry is gone with the session')
})

test('`new proj: hi` in General drops the topic\'s entry: another start of the folder replaces it', async () => {
  const h = await groupWithSession()
  await registeredNewForTopic(h)
  assert.ok(h.router.topicNext.has(tgThread(100)))
  await h.chat.inbound(textFrom('new proj: hi', { messageId: tgMsg(75), chat: GROUP_CHAT }))
  await flush()
  const prompt = h.chat.sent.find((x) => x.text === 'Start proj: read-only or full?')!
  await h.chat.callback({ pressId: 'cb', data: prompt.opts!.rows![0][0].data, message: prompt.id, from: OWNER, chat: GROUP_CHAT })
  await flush()
  assert.ok(!h.router.topicNext.has(tgThread(100)), 'the folder\'s new start drops the entry')
})

test('the first write of the new session drops the topic\'s entry', async () => {
  const h = await groupWithSession()
  const { conn } = await registeredNewForTopic(h)
  assert.ok(h.router.topicNext.has(tgThread(100)))
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'Done.', kind: 'response' })
  await flush()
  assert.ok(!h.router.topicNext.has(tgThread(100)), 'the session wrote in the topic: the entry ends')
})

test('after two hours the topic\'s entry lapses: a plain message does not go to the new session, which stays registered', async () => {
  const h = await groupWithSession()
  const { fresh } = await registeredNewForTopic(h)
  h.clock.advance(2 * 60 * 60 * 1000 + 1)
  await flush()
  await h.chat.inbound(textFrom('plain', { messageId: tgMsg(80), chat: topicChat(100) }))
  await flush()
  assert.ok(!h.agent.sent.some((x) => x.key === fresh.key), 'the lapsed entry sends nothing to the new session')
  assert.ok(h.router.registry.list().some((x) => x.key === fresh.key), 'the session is still registered')
})

test('a message older than the /new but handled after it goes to the old session, and the entry stays', async () => {
  const h = await groupWithSession()
  await registeredNewForTopic(h)
  const old = sessionOf(h.router, 4242)
  // A voice message is routed after its transcription: its id is older than the /new (60).
  await h.chat.inbound(textFrom('said before the /new', { messageId: tgMsg(55), chat: topicChat(100) }))
  await flush()
  assert.deepEqual(h.agent.sent.map((x) => x.key), [old.key])
  assert.ok(h.router.topicNext.has(tgThread(100)), 'the entry stays for later messages')
})
