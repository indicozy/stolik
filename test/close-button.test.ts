// The "Done, close" button under the last answer of a router-started session: where it goes, when it goes, what a tap does,
// and the chat port methods that carry it. Fake ports and the fake clock; the session is a registered channel session.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeChat, FakeConn, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'
import { QueuedChat } from '../src/adapters/chat/queued.ts'
import { OutboundQueues } from '../src/brain/outbound-queue.ts'
import { TracedChat } from '../src/router/traced-chat.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { FakeQueueClock } from './helpers/queue-clock.ts'
import type { PendingAsk, PendingPerm } from '../src/router/shared.ts'

const PROJ = '/work/cb/proj'
const PID = 4343
const SID = 'cb-sess-1'
const LABEL = 'Done, close'
const buttonRows = (key: string) => [[{ text: `✅ ${LABEL}`, data: `cd:${key}` }]]

// A DM-mode router with one channel session in PROJ (pid 4343), spawned by the router unless `spawned: false`.
async function session(opts: { spawned?: boolean; closeButton?: boolean } = {}) {
  const h = harness({ closeButton: opts.closeButton })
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
const stop = async (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn) => {
  h.agent.receive(conn, { t: 'hook', event: 'Stop', claudePid: PID, cwd: PROJ, payload: { session_id: SID } })
  await flush()
}
const lastId = (h: { chat: FakeChat }) => h.chat.sent.at(-1)!.id
const kb = (h: { chat: FakeChat }) => h.chat.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows }))
const signalsTo = (h: { platform: { signals: Array<{ pid: number; sig: string }> } }) => h.platform.signals.filter((x) => x.pid === PID)
const press = (h: { chat: { callback: (c: any) => Promise<void> } }, data: string, message: unknown, pressId = 'cb-1') =>
  h.chat.callback({ pressId, data, message, from: OWNER, chat: undefined })

test('a router-started session: the last message of the turn answer gets the button, and its text is not sent again', async () => {
  const h = await session()
  await reply(h, h.conn, 'The answer.')
  const id = lastId(h)
  const sentBefore = h.chat.sent.length
  assert.deepEqual(kb(h), [], 'no button while the turn runs')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [{ messageId: id, rows: buttonRows(h.key) }])
  assert.equal(h.chat.sent.length, sentBefore, 'the text is not sent again')
})

test('a session opened at the desk gets no button', async () => {
  const h = await session({ spawned: false })
  await reply(h, h.conn, 'Desk answer.')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [])
})

test('closeButton false in the config turns the button off', async () => {
  const h = await session({ closeButton: false })
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [])
})

test('an open permission prompt of the session keeps the button off', async () => {
  const h = await session()
  h.router.pending.set('perm-open', { session: h.s } as unknown as PendingPerm)
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [])
})

test('an open question of the session keeps the button off', async () => {
  const h = await session()
  h.router.asks.set('ask-open', { session: h.s } as unknown as PendingAsk)
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [])
})

test('a queued phone message keeps the button off until its own turn', async () => {
  const h = await session()
  h.s.pendingTg = { messageId: tgMsg(900), thread: null, replied: false }
  h.s.phoneQueued = true
  h.s.phoneTurn = true
  await reply(h, h.conn, 'Answer for the first message.')
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [])
})

test('a task that ends with [SILENT] has nothing to report and gets no button', async () => {
  const h = await session()
  h.s.taskTurn = true
  h.agent.receive(h.conn, { t: 'hook', event: 'Stop', claudePid: PID, cwd: PROJ, payload: { session_id: SID, last_assistant_message: '[SILENT]' } })
  await flush()
  assert.deepEqual(kb(h), [])
  assert.equal(h.chat.sent.length, 0)
})

test('a newer answer gets the button and the older message loses its own', async () => {
  const h = await session()
  await reply(h, h.conn, 'First answer.')
  const first = lastId(h)
  await stop(h, h.conn)
  await reply(h, h.conn, 'Second answer.')
  const second = lastId(h)
  await stop(h, h.conn)
  assert.deepEqual(kb(h), [
    { messageId: first, rows: buttonRows(h.key) },
    { messageId: first, rows: [] },
    { messageId: second, rows: buttonRows(h.key) },
  ])
})

test('a new message delivered to the session takes the button off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await h.chat.inbound(textFrom('one more thing'))
  await flush()
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
})

test('closing the session takes the button off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await h.chat.inbound(textFrom(`/close ${h.name}`))
  await flush()
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
  assert.deepEqual(signalsTo(h).map((x) => x.sig), ['SIGTERM'])
})

test('the owner tapping the button on an idle session says Closing and closes it as /close does', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await press(h, `cd:${h.key}`, id)
  await flush()
  assert.deepEqual(h.chat.answers, [{ id: 'cb-1', text: 'Closing' }])
  assert.deepEqual(signalsTo(h).map((x) => x.sig), ['SIGTERM'])
})

test('a tap during a turn only says Still working, and closes nothing', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  h.agent.receive(h.conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: PID, cwd: PROJ, payload: { session_id: SID, from_channel: false } })
  await flush()
  await press(h, `cd:${h.key}`, id)
  await flush()
  assert.deepEqual(h.chat.answers, [{ id: 'cb-1', text: 'Still working. Send /close to close it anyway.' }])
  assert.deepEqual(signalsTo(h), [])
})

test('a tap on a session that is gone says Already closed. and the button goes', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await h.chat.inbound(textFrom(`/close ${h.name}`))
  await flush()
  await press(h, `cd:${h.key}`, id, 'cb-dying')
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-dying', text: 'Already closing.' })
  h.router.registry.remove(h.s.key)
  h.chat.keyboards.length = 0
  await press(h, `cd:${h.key}`, id, 'cb-gone')
  await flush()
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-gone', text: 'Already closed.' })
  assert.deepEqual(kb(h), [{ messageId: id, rows: [] }])
  assert.equal(signalsTo(h).length, 1, 'no second close')
})

test('a key that matches no session (after a router restart) says Already closed. and closes nothing in the folder', async () => {
  const h = await session()
  await press(h, 'cd:some-old-key', tgMsg(1), 'cb-old')
  await flush()
  assert.deepEqual(h.chat.answers, [{ id: 'cb-old', text: 'Already closed.' }])
  assert.deepEqual(signalsTo(h), [])
})

test('a button the router does not know (left by a crash) closes nothing, also when its key is in use again', async () => {
  const h = await session()
  await press(h, `cd:${h.key}`, tgMsg(1), 'cb-left')
  await flush()
  assert.deepEqual(h.chat.answers, [{ id: 'cb-left', text: 'This button is out of date. Send /close to close a session.' }])
  assert.deepEqual(kb(h), [{ messageId: tgMsg(1), rows: [] }])
  assert.deepEqual(signalsTo(h), [])
})

test('a second tap after the first close does nothing more', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await press(h, `cd:${h.key}`, id, 'cb-1')
  await flush()
  await press(h, `cd:${h.key}`, id, 'cb-2')
  await flush()
  assert.equal(signalsTo(h).length, 1, 'one close, no more')
})

test('router stop takes the button off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await h.router.stop()
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
})

test('a failed keyboard edit is logged and changes nothing else', async () => {
  const h = await session()
  h.chat.keyboardFails = true
  await reply(h, h.conn, 'Answer.')
  const sentBefore = h.chat.sent.length
  await stop(h, h.conn)
  assert.equal(h.chat.sent.length, sentBefore)
  assert.deepEqual(signalsTo(h), [])
  assert.ok(h.logger.lines.some((l) => l.includes('close button')), 'the failure is logged')
})

test('the keyboard edit reaches the inner port through TracedChat and the queued wrapper', async () => {
  const inner = new FakeChat()
  const queued = new QueuedChat(inner, '-1001', new OutboundQueues(new FakeQueueClock(), inner.capabilities.rate))
  const chat = new TracedChat(queued, null)
  await chat.editKeyboard(tgMsg(7), buttonRows('k1'))
  assert.deepEqual(inner.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows })), [{ messageId: tgMsg(7), rows: buttonRows('k1') }])
  await chat.clearButtons(tgMsg(8))
  assert.deepEqual(inner.clearedKeyboards.map((k) => k.messageId), [tgMsg(8)])
})
