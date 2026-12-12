// /resume in topics (plan 2.15, ticket 22), group mode through the router with fake ports: the picker in General, a resume
// that reopens the folder's topic, the folder topic kept after 7 days, a live channel session pointed to its topic, and a
// live session without a channel given the Remote Control hint.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
const DAY = 24 * 60 * 60 * 1000
const WEEK = 7 * DAY
import { FakeAgent, FakeConn, HOME, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'
import { resolveProfiles, type ResolvedProfiles } from '../src/brain/profiles.ts'
import { tgChat, tgThread } from '../src/adapters/chat/tg-ids.ts'
import type { ChatLogPort } from '../src/ports.ts'
import type { ChatLine } from '../src/brain/chatlog.ts'

const PROJ = `${HOME}/proj`
const GROUP = -1001234567890
const GROUP_ID = tgChat(GROUP)
const GROUP_CHAT = { kind: 'home' as const, id: GROUP_ID, thread: null }
const SID = '11111111-2222-4333-8444-555555555555'
const TRANSCRIPT = `${HOME}/t.jsonl`

class RecordingLog implements ChatLogPort {
  readonly lines: ChatLine[] = []
  append(line: ChatLine): void {
    this.lines.push(line)
  }
  attachmentPath(): null {
    return null
  }
  recentExchanges(): ChatLine[] {
    return []
  }
}

// A group-mode router with one channel session in PROJ (pid 4242), its topic created (thread 100). It has announced its
// backend session id through a hook, so /resume can recognise the transcript as live.
async function groupWithSession(chatLog?: ChatLogPort, extra: { piAgent?: FakeAgent; profiles?: ResolvedProfiles } = {}) {
  const h = harness({ groupId: tgChat(GROUP), chatLog, ...extra })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.platform.files.set(TRANSCRIPT, { isFile: true, size: 1 })
  h.agent.trusted.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  h.agent.receive(conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: { session_id: SID } })
  await flush()
  return { ...h, conn }
}

function transcript(mtime: number) {
  return [{ id: SID, path: TRANSCRIPT, cwd: PROJ, title: 'Fix the parser', mtime, entrypoint: 'cli' }]
}

// Sends /resume in General, then taps the first item of the list.
async function resumeFirst(h: Awaited<ReturnType<typeof groupWithSession>>) {
  await h.chat.inbound(textFrom('/resume', { chat: GROUP_CHAT }))
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  const data = String(list.opts?.rows?.[0]?.[0]?.data)
  await h.chat.callback({ pressId: 'cbR', data, message: list.id, from: OWNER, chat: GROUP_CHAT })
  await flush()
  return list
}

test('the picker is a General message: no thread, and it is written to the chat log', async () => {
  const log = new RecordingLog()
  const h = await groupWithSession(log)
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  await h.chat.inbound(textFrom('/resume', { chat: GROUP_CHAT }))
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list)
  assert.equal(list.chat, 'group')
  assert.equal(list.opts?.thread, undefined)
  const line = log.lines.find((l) => l.kind === 'resume')
  assert.ok(line, 'the picker is logged')
  assert.equal(line.dir, 'out')
  assert.equal(line.topic_id, null)
  assert.equal(line.tg_message_id, list.id)
})

test('an ended session resumes in tmux, into its folder topic: no close, no reopen, no new topic', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.platform.dead.add(4242)
  h.clock.advance(60_000)
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op !== 'create'), [])

  await resumeFirst(h)
  assert.deepEqual(h.agent.startedSessions.map((x) => x.extra), [['--resume', SID]])
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op !== 'create'), [])
  assert.equal(h.chat.topicOps.filter((o) => o.op === 'create').length, 1, 'no new topic')
})

test('the folder topic is never closed or deleted: after 7 days, /resume uses it, with no new topic', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.platform.dead.add(4242)
  h.clock.advance(60_000)
  await flush()
  h.clock.advance(WEEK + DAY)
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op !== 'create'), [], 'not closed, not deleted')

  await resumeFirst(h)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: h.agent.spawnTokens[0] })
  await flush()
  assert.deepEqual(h.chat.topicOps.filter((o) => o.op !== 'create'), [])
  assert.equal(h.chat.topicOps.filter((o) => o.op === 'create').length, 1, 'no second topic')
})

test('a session that is live in its channel is pointed to its topic, not resumed', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.agent.live.set(SID, 4242)
  await resumeFirst(h)
  assert.deepEqual(h.agent.startedSessions, [], 'nothing is started')
  const note = h.chat.sent.find((s) => s.text.includes('already live'))
  assert.ok(note, 'the pointer is sent')
  assert.match(note.text, /in its topic "proj"/)
  assert.equal(note.chat, 'group')
})

test('a session that is live without a channel gets the Remote Control hint, and is never forked', async () => {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.platform.files.set(TRANSCRIPT, { isFile: true, size: 1 })
  h.agent.trusted.add(PROJ)
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.agent.live.set(SID, 7777)
  await resumeFirst(h)
  assert.deepEqual(h.agent.startedSessions, [])
  const hint = h.chat.sent.find((s) => s.text.includes('Remote Control'))
  assert.ok(hint, 'the Remote Control hint is sent')
})

test('the picker tap of a transcript that is gone says so, and starts nothing', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.platform.files.delete(TRANSCRIPT)
  h.platform.dead.add(4242)
  h.clock.advance(60_000)
  await flush()
  await resumeFirst(h)
  assert.deepEqual(h.agent.startedSessions, [])
  assert.ok(h.chat.sent.some((s) => s.text.includes('transcript is gone')))
})

test('a plain /resume with nothing to resume says so in General', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = []
  await h.chat.inbound(textFrom('/resume', { chat: GROUP_CHAT }))
  const reply = h.chat.sent.find((s) => s.text === 'No agent sessions to resume.')
  assert.ok(reply)
  assert.equal(reply.opts?.thread, undefined)
})

test('a session whose channel has gone is not live: /resume starts it again, with no "already live" pointer', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.agent.disconnect(h.conn)
  await flush()
  h.agent.live.delete(SID)
  await resumeFirst(h)
  assert.equal(h.chat.sent.find((s) => s.text.includes('already live')), undefined, 'no pointer')
  assert.equal(h.agent.startedSessions.length, 1, 'the ended session is resumed')
})

// /resume typed in a folder topic: the picker of that folder's sessions, in that topic (thread 100).
const topicChat = (threadId: number) => ({ kind: 'home' as const, id: GROUP_ID, thread: tgThread(threadId) })
const OTHER = `${HOME}/other`
const OTHER_SID = '66666666-7777-4888-8999-aaaaaaaaaaaa'

test('/resume@bot in a folder topic sends the picker into that topic, listing only that folder, and starts or delivers nothing', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = [
    ...transcript(h.clock.now() - 60_000),
    { id: OTHER_SID, path: `${HOME}/o.jsonl`, cwd: OTHER, title: 'Other folder work', mtime: h.clock.now() - 30_000, entrypoint: 'cli' },
  ]
  h.platform.dead.add(4242)
  h.clock.advance(60_000)
  await flush()
  const before = h.conn.sent.length
  await h.chat.inbound(textFrom('/resume@bot', { chat: topicChat(100) }))
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  assert.equal(list.opts?.thread, tgThread(100), 'into the folder topic')
  assert.equal(list.opts?.rows?.length, 1, 'only the folder transcript is listed')
  assert.equal(h.agent.startedSessions.length, 0, 'nothing is spawned')
  assert.equal(h.conn.sent.length, before, 'nothing is delivered to the session')
})

test('/resume in a folder topic with no transcripts for that folder says so in the topic, and starts nothing', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = [{ id: OTHER_SID, path: `${HOME}/o.jsonl`, cwd: OTHER, title: 'Other folder work', mtime: h.clock.now(), entrypoint: 'cli' }]
  await h.chat.inbound(textFrom('/resume', { chat: topicChat(100) }))
  const reply = h.chat.sent.find((s) => s.text === 'No sessions to resume in this folder.')
  assert.ok(reply, 'the empty notice is sent')
  assert.equal(reply.opts?.thread, tgThread(100))
  assert.equal(h.chat.sent.find((s) => s.text.startsWith('Pick a session')), undefined, 'no picker')
  assert.deepEqual(h.agent.startedSessions, [])
})

test('a topic picker tap for an ended session says "Resuming" in that topic', async () => {
  const h = await groupWithSession()
  h.agent.transcripts = transcript(h.clock.now() - 60_000)
  h.platform.dead.add(4242)
  h.clock.advance(60_000)
  await flush()
  await h.chat.inbound(textFrom('/resume', { chat: topicChat(100) }))
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  const data = String(list.opts?.rows?.[0]?.[0]?.data)
  await h.chat.callback({ pressId: 'cbT', data, message: list.id, from: OWNER, chat: topicChat(100) })
  await flush()
  assert.deepEqual(h.agent.startedSessions.map((x) => x.extra), [['--resume', SID]])
  const status = h.chat.sent.find((s) => s.text.startsWith('🔁 Resuming'))
  assert.ok(status, 'the Resuming status is sent')
  assert.equal(status.opts?.thread, tgThread(100), 'to the folder topic')
})

test('a pi /resume tap in a folder topic says "Resuming" in that topic, not in General', async () => {
  const pi = new FakeAgent()
  const profiles = resolveProfiles({
    defaultAgent: 'claude',
    profiles: { pi: { engine: 'pi', model: 'qwen', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } } },
  })
  const h = await groupWithSession(undefined, { piAgent: pi, profiles })
  const state = '/state/pi/stolik-old1.sqlite'
  h.platform.files.set(state, { isFile: true, size: 1 })
  pi.transcripts = [{ id: 'stolik-old1', path: state, cwd: PROJ, title: 'Pi task', mtime: h.clock.now() - 60_000, entrypoint: 'pi', profile: 'pi' }]
  await h.chat.inbound(textFrom('/resume', { chat: topicChat(100) }))
  const list = h.chat.sent.find((s) => s.text.startsWith('Pick a session'))
  assert.ok(list, 'the picker is sent')
  assert.equal(list.opts?.thread, tgThread(100), 'the picker is in the folder topic')
  const data = String((list.opts?.rows as Array<Array<{ data: string }>>)[0][0].data)
  await h.chat.callback({ pressId: 'cbPi', data, message: list.id, from: OWNER, chat: topicChat(100) })
  await flush()
  assert.equal(pi.startedSessions.length, 1, 'the pi backend started')
  const status = h.chat.sent.find((s) => s.text.startsWith('🔁 Resuming'))
  assert.ok(status, 'the Resuming status is sent')
  assert.equal(status.opts?.thread, tgThread(100), 'to the folder topic')
  assert.equal(h.chat.sent.filter((s) => s.text.startsWith('🔁 Resuming') && s.opts?.thread === undefined).length, 0, 'none in General')
})
