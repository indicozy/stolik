// The "📊 Status" button under each answer: where it goes, when it moves, what a tap reads, and the retired "cd:" button.
// Fake ports and the fake clock; the session is a registered channel session.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeChat, FakeConn, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { transcriptPath } from '../src/adapters/transcripts.ts'
import type { PendingPerm } from '../src/router/shared.ts'

const PROJ = '/work/cb/proj'
const PID = 4343
const SID = 'cb-sess-1'
const LABEL = '📊 Status'
const buttonRows = (key: string) => [[{ text: LABEL, data: `st:${key}` }]]

// A router with one channel session in PROJ (pid 4343), spawned by the router unless `spawned: false`.
async function session(opts: { spawned?: boolean; statusButton?: boolean; home?: string } = {}) {
  const h = harness({ statusButton: opts.statusButton, home: opts.home })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: PID, cwd: PROJ })
  await flush()
  const s = h.router.registry.list()[0]
  s.backendSessionId = SID
  s.spawned = opts.spawned ?? true
  return { ...h, s, conn, name: s.name, key: String(s.key) }
}

const reply = async (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn, text: string) => {
  h.agent.receive(conn, { t: 'reply', reqId: `r-${text}`, text, kind: 'response' })
  await flush()
}
const hook = async (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn, event: string) => {
  h.agent.receive(conn, { t: 'hook', event, claudePid: PID, cwd: PROJ, payload: { session_id: SID, from_channel: false } })
  await flush()
}
const stop = (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn) => hook(h, conn, 'Stop')
const lastId = (h: { chat: FakeChat }) => h.chat.sent.at(-1)!.id
const kb = (h: { chat: FakeChat }) => h.chat.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows }))
const signalsTo = (h: { platform: { signals: Array<{ pid: number; sig: string }> } }) => h.platform.signals.filter((x) => x.pid === PID)
const press = (h: { chat: { callback: (c: any) => Promise<void> } }, data: string, message: unknown, pressId = 'cb-1') =>
  h.chat.callback({ pressId, data, message, from: OWNER, chat: undefined })
const statusText = (h: { chat: FakeChat }) => h.chat.sent.at(-1)!.text

test('the button is on the answer as soon as it is sent, also mid-turn', async () => {
  const h = await session()
  await reply(h, h.conn, 'The answer.')
  assert.deepEqual(kb(h), [{ messageId: lastId(h), rows: buttonRows(h.key) }])
})

test('a new message from the owner does not take the button off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await h.chat.inbound(textFrom('one more thing'))
  await flush()
  assert.equal(kb(h).some((k) => k.rows.length === 0), false)
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: buttonRows(h.key) })
})

test('a newer answer moves the button and the older message loses its own', async () => {
  const h = await session()
  await reply(h, h.conn, 'First answer.')
  const first = lastId(h)
  await reply(h, h.conn, 'Second answer.')
  const second = lastId(h)
  assert.deepEqual(kb(h), [
    { messageId: first, rows: buttonRows(h.key) },
    { messageId: first, rows: [] },
    { messageId: second, rows: buttonRows(h.key) },
  ])
})

test('a session opened at the desk gets the button too', async () => {
  const h = await session({ spawned: false })
  await reply(h, h.conn, 'Desk answer.')
  assert.deepEqual(kb(h), [{ messageId: lastId(h), rows: buttonRows(h.key) }])
})

test('statusButton false in the config turns the button off', async () => {
  const h = await session({ statusButton: false })
  await reply(h, h.conn, 'Answer.')
  assert.deepEqual(kb(h), [])
})

test('the state line: idle after a turn, working mid-turn, waiting, closing', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  await press(h, `st:${h.key}`, lastId(h))
  assert.match(statusText(h), /💤 Idle for/)
  await hook(h, h.conn, 'UserPromptSubmit')
  await press(h, `st:${h.key}`, lastId(h), 'cb-2')
  assert.match(statusText(h), /🛠 Working for/)
  h.router.pending.set('perm-open', { session: h.s } as unknown as PendingPerm)
  await press(h, `st:${h.key}`, lastId(h), 'cb-3')
  assert.match(statusText(h), /✋ Waiting for your answer/)
  h.router.pending.clear()
  h.router.closing.add(h.s.key)
  await press(h, `st:${h.key}`, lastId(h), 'cb-4')
  assert.match(statusText(h), /🚪 Closing/)
})

test('a tap reads the session: the history and the busy flag do not change, and it is a reply to the tapped message', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  await hook(h, h.conn, 'UserPromptSubmit')
  const historyBefore = h.s.history.length
  const id = lastId(h)
  await press(h, `st:${h.key}`, id)
  await flush()
  assert.equal(h.s.history.length, historyBefore)
  assert.equal(h.s.inTurn, true)
  assert.equal(h.chat.sent.at(-1)!.opts?.replyTo, id)
  assert.equal(h.chat.answers.at(-1)?.id, 'cb-1')
})

test('a real transcript and a helper in a temp home: the status shows the helper and the latest message', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-home-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    const file = transcriptPath(home, PROJ, SID)!
    mkdirSync(join(file.replace(/\.jsonl$/, ''), 'subagents'), { recursive: true })
    writeFileSync(join(file.replace(/\.jsonl$/, ''), 'subagents', 'agent-abc123.jsonl'), '{}\n')
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /Helpers: 1 running/)
    assert.match(statusText(h), /Latest messages\nBot: Answer\./)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a tap on a session that is gone says it has ended, and the button goes', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  h.router.registry.remove(h.s.key)
  await press(h, `st:${h.key}`, id, 'cb-gone')
  await flush()
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-gone', text: 'This session has ended.' })
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
})

test('the retired cd: button closes nothing and is taken off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await press(h, `cd:${h.key}`, id, 'cb-old')
  await flush()
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-old', text: 'This button is gone. Send /close to close a session.' })
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
  assert.deepEqual(signalsTo(h), [])
})

test('the keyboard edit reaches the inner port through TracedChat and the queued wrapper', async () => {
  const { QueuedChat } = await import('../src/adapters/chat/queued.ts')
  const { OutboundQueues } = await import('../src/brain/outbound-queue.ts')
  const { TracedChat } = await import('../src/router/traced-chat.ts')
  const { FakeQueueClock } = await import('./helpers/queue-clock.ts')
  const inner = new FakeChat()
  const queued = new QueuedChat(inner, '-1001', new OutboundQueues(new FakeQueueClock(), inner.capabilities.rate))
  const chat = new TracedChat(queued, null)
  await chat.editKeyboard(tgMsg(7), buttonRows('k1'))
  assert.deepEqual(inner.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows })), [{ messageId: tgMsg(7), rows: buttonRows('k1') }])
})
