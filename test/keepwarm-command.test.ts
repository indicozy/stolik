// /keepwarm through the router: in a folder topic (the topic's session, or the one a bare /new started), and in General or
// a DM (a swipe-reply, or a bare /keepwarm that asks for a reply). The command goes to the session's terminal; the answer
// comes back labelled with the session's name.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeConn, flush, harness, HOME, textFrom, type FakeChat } from './helpers/fakes.ts'
import { tgChat, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { parseKeepwarmCommand } from '../src/brain/keepwarm.ts'
import type { KeepwarmOutcome } from '../src/adapters/keepwarm.ts'


const PROJ = `${HOME}/proj`
const GROUP = -1001234567890
const GROUP_ID = tgChat(GROUP)
const PID = 4242
const TMUX = 'stolik-proj'
const GENERAL_CHAT = { kind: 'home' as const, id: GROUP_ID, thread: null }
const topicChat = (threadId: number) => ({ kind: 'home' as const, id: GROUP_ID, thread: tgThread(threadId) })

type Call = { tmux: string; cwd: string; sessionId: string | null; command: string }

// A group-mode router with one claude session in PROJ (pid 4242), its topic (thread 100) created, and a recording
// sendKeepwarm that answers `outcome` (default: answered).
async function groupWithSession(outcome: KeepwarmOutcome = { kind: 'answered', text: 'Warm until 19:40.' }) {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: PID, cwd: PROJ })
  await flush()
  const calls: Call[] = []
  h.router.sendKeepwarm = async (tmux, cwd, sessionId, command) => {
    calls.push({ tmux, cwd, sessionId, command })
    return outcome
  }
  const s = h.router.registry.list()[0]
  return { ...h, conn, s, name: s.name, calls }
}

// The session is in a terminal stolik can reach: the router knows its tmux session.
const inTerminal = (h: { router: { tmuxBySession: Map<unknown, string> }; s: { key: unknown } }) => h.router.tmuxBySession.set(h.s.key, TMUX)

const sentWith = (chat: FakeChat, text: string) => {
  const hit = chat.sent.find((s) => s.text.includes(text))
  assert.ok(hit, `sent: ${text}`)
  return hit
}

test('the length parser takes 1 minute to 24 hours as typed, and status for a bare command', () => {
  assert.deepEqual(parseKeepwarmCommand(''), { kind: 'status' })
  assert.deepEqual(parseKeepwarmCommand('status'), { kind: 'status' })
  for (const ok of ['1m', '90m', '8h', '2h30m', '24h']) {
    assert.deepEqual(parseKeepwarmCommand(ok), { kind: 'length', length: ok, minutes: minutesOf(ok) }, ok)
  }
})

test('the length parser refuses off, always, every, out-of-range and anything else with a short text', () => {
  for (const bad of ['0m', '24h1m', '25h', 'banana', '90', '1.5h', '1h-2m']) {
    const r = parseKeepwarmCommand(bad)
    assert.equal(r.kind, 'refuse', bad)
  }
  const off = parseKeepwarmCommand('off')
  assert.equal(off.kind, 'refuse')
  assert.match(off.kind === 'refuse' ? off.text : '', /terminal/, 'off is for the terminal')
  for (const w of ['always', 'every']) assert.equal(parseKeepwarmCommand(w).kind, 'refuse', w)
})

test('/keepwarm status in a folder topic sends the command to the topic session and answers with its name', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  assert.deepEqual(h.calls, [{ tmux: TMUX, cwd: PROJ, sessionId: h.s.backendSessionId, command: '/keepwarm status' }])
  const reply = sentWith(h.chat, 'Warm until 19:40.')
  assert.equal(reply.text, `[${h.name}] Warm until 19:40.`)
  assert.equal(reply.opts?.thread, tgThread(100))
})

test('a bare /keepwarm in a folder topic asks for status', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm', { chat: topicChat(100) }))
  assert.deepEqual(h.calls.map((c) => c.command), ['/keepwarm status'])
})

test('/keepwarm 8H in a folder topic sends the length in lower case', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm 8H', { chat: topicChat(100) }))
  assert.deepEqual(h.calls.map((c) => c.command), ['/keepwarm 8h'])
})

test('/keepwarm 90m in a folder topic sends the length as typed', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm 2h30m', { chat: topicChat(100) }))
  assert.deepEqual(h.calls.map((c) => c.command), ['/keepwarm 2h30m'])
})

test('/keepwarm off in a topic refuses and sends nothing', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm off', { chat: topicChat(100) }))
  assert.equal(h.calls.length, 0)
  sentWith(h.chat, 'terminal')
})

test('/keepwarm in a topic with no live session says so and sends nothing', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: topicChat(999) }))
  sentWith(h.chat, 'No live session in this topic to keep warm.')
  assert.equal(h.calls.length, 0)
})

test('/keepwarm refuses a session that is not claude', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  h.s.agent = 'opencode'
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: topicChat(100) }))
  sentWith(h.chat, `${h.name} is not a Claude session`)
  assert.equal(h.calls.length, 0)
})

test('/keepwarm refuses a session the router has no terminal for', async () => {
  const h = await groupWithSession()
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: topicChat(100) }))
  sentWith(h.chat, `${h.name} is not in a terminal stolik can reach`)
  assert.equal(h.calls.length, 0)
})

test('/keepwarm refuses a session that is mid-turn', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  h.s.inTurn = true
  h.s.lastActive = h.router.clock.now()
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: topicChat(100) }))
  sentWith(h.chat, `${h.name} is mid-turn`)
  assert.equal(h.calls.length, 0)
})

test('a swipe-reply /keepwarm in General targets the session that wrote the replied-to message', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  h.agent.receive(h.conn, { t: 'reply', reqId: 'r-1', text: 'Answer from the session.', kind: 'response' })
  await flush()
  const answer = sentWith(h.chat, 'Answer from the session.')
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: GENERAL_CHAT, replyToId: answer.id }))
  assert.deepEqual(h.calls.map((c) => c.command), ['/keepwarm 8h'])
  sentWith(h.chat, `[${h.name}] Warm until 19:40.`)
})

test('a bare /keepwarm in General closes nothing and asks for a reply, listing the live sessions', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm 8h', { chat: GENERAL_CHAT }))
  assert.equal(h.calls.length, 0)
  const reply = sentWith(h.chat, 'Which session?')
  assert.ok(reply.text.includes('Reply /keepwarm to one of its messages'), reply.text)
  assert.ok(reply.text.includes(`Live: ${h.name}.`), 'the live sessions are listed')
})

test('a keep-warm answer that did not come back is said in one plain sentence', async () => {
  const h = await groupWithSession({ kind: 'no-answer' })
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  sentWith(h.chat, `${h.name} did not answer.`)
})

test('a keep-warm command the terminal refuses is said in one plain sentence, for each refusal', async () => {
  for (const [reason, text] of [
    ['no-prompt', 'has no prompt'],
    ['unsent-text', "The session's input box has unsent text, so I typed nothing. Send or clear it at the terminal, then try again."],
    ['copy-mode', 'Someone is scrolling in that terminal, so I typed nothing. Leave scroll mode there and try again.'],
    ['prompt-changed', 'The prompt changed while I was typing, so I did not press Enter. The command may still be in the input box: clear it at the terminal before trying again.'],
  ] as const) {
    const h = await groupWithSession({ kind: 'refused', reason })
    inTerminal(h)
    await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
    sentWith(h.chat, text)
  }
})

test('a failed keep-warm command is said in one plain sentence', async () => {
  const h = await groupWithSession({ kind: 'failed', error: 'boom' })
  inTerminal(h)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  sentWith(h.chat, `Couldn't reach ${h.name}'s terminal.`)
})

test('with no keep-warm dependency wired, /keepwarm fails in one plain sentence', async () => {
  const h = await groupWithSession()
  inTerminal(h)
  h.router.sendKeepwarm = (async () => ({ kind: 'failed', error: 'not wired' })) as typeof h.router.sendKeepwarm
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  sentWith(h.chat, `Couldn't reach ${h.name}'s terminal.`)
})

// Minutes of a length as typed (`90m`, `8h`, `2h30m`), for the expected parse.
function minutesOf(s: string): number {
  const h = /(\d+)h/.exec(s)
  const m = /(\d+)m/.exec(s)
  return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0)
}

// A claude session registered after a router restart: its register carries the claude pid and (unless `spawnToken` is
// null) the token of the spawn that started it. The router's tmux lookup is `lookup`; no spawn queue is waiting.
async function restartedSession(lookup: (pid: number) => Promise<string | null>, spawnToken: string | null = 'tok-restart') {
  const h = harness({ groupId: tgChat(GROUP) })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.router.tmuxOfPid = lookup
  const conn = new FakeConn()
  h.agent.receive(conn, spawnToken === null ? { t: 'register', claudePid: PID, cwd: PROJ } : { t: 'register', claudePid: PID, cwd: PROJ, spawnToken })
  await flush()
  const calls: Call[] = []
  h.router.sendKeepwarm = async (tmux, cwd, sessionId, command) => {
    calls.push({ tmux, cwd, sessionId, command })
    return { kind: 'answered', text: 'Warm until 19:40.' }
  }
  const s = h.router.registry.list()[0]
  return { ...h, conn, s, name: s.name, calls }
}

test('after a restart, a claude session with a spawn token gets its tmux name back, so /keepwarm status reaches it', async () => {
  const looked: number[] = []
  const h = await restartedSession(async (pid) => {
    looked.push(pid)
    return TMUX
  })
  assert.deepEqual(looked, [PID])
  assert.equal(h.router.tmuxBySession.get(h.s.key), TMUX)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  assert.deepEqual(h.calls.map((c) => c.tmux), [TMUX])
})

test('a claude session without a spawn token is never looked up or mapped, so /keepwarm is refused', async () => {
  let looks = 0
  const h = await restartedSession(async () => {
    looks++
    return TMUX
  }, null)
  assert.equal(looks, 0)
  assert.equal(h.router.tmuxBySession.has(h.s.key), false)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  assert.deepEqual(h.calls, [])
  sentWith(h.chat, 'not in a terminal stolik can reach')
})

test('a lookup that finds no session leaves the session unmapped, and /keepwarm is refused', async () => {
  const h = await restartedSession(async () => null)
  assert.equal(h.router.tmuxBySession.has(h.s.key), false)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  assert.deepEqual(h.calls, [])
  sentWith(h.chat, 'not in a terminal stolik can reach')
})

test('a lookup that rejects leaves the session registered and unmapped, and does not crash', async () => {
  const h = await restartedSession(async () => {
    throw new Error('tmux is down')
  })
  assert.equal(h.conn.sent.some((m) => m.t === 'registered' && m.name === h.name), true)
  assert.equal(h.router.registry.get(h.s.key), h.s)
  assert.equal(h.router.tmuxBySession.has(h.s.key), false)
  await h.chat.inbound(textFrom('/keepwarm status', { chat: topicChat(100) }))
  assert.deepEqual(h.calls, [])
  sentWith(h.chat, 'not in a terminal stolik can reach')
})

test('a lookup result does not overwrite a tmux name already in the map', async () => {
  let answer: (v: string | null) => void = () => {}
  const h = await restartedSession(() => new Promise((resolve) => (answer = resolve)))
  h.router.tmuxBySession.set(h.s.key, 'set-by-hand')
  answer(TMUX)
  await flush()
  assert.equal(h.router.tmuxBySession.get(h.s.key), 'set-by-hand')
})

test('a session gone before the lookup resolves leaves no map entry', async () => {
  let answer: (v: string | null) => void = () => {}
  const h = await restartedSession(() => new Promise((resolve) => (answer = resolve)))
  h.router.registry.remove(h.s.key)
  answer(TMUX)
  await flush()
  assert.equal(h.router.tmuxBySession.has(h.s.key), false)
})
