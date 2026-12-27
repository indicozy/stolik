// A session started by a scheduled task (an addon message, origin 'addon') finishes silently when its turn ends with
// exactly [SILENT]. Any other text is forwarded, and so is [SILENT] in a turn the owner started.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { send } from '../src/router/deliver.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const GROUP = -1001234567890
const GROUP_ID = tgChat(GROUP)
const topicChat = (threadId: number) => ({ kind: 'home' as const, id: GROUP_ID, thread: tgThread(threadId) })
const THREAD = 100
const PID = 4242

// A group-mode router with one channel session in PROJ (pid 4242), its topic created (thread 100).
async function groupWithSession() {
  const h = harness({ groupId: GROUP_ID })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: PID, cwd: PROJ })
  await flush()
  return { ...h, conn }
}

// The one session of the router.
const onlySession = (router: { registry: { list(): Array<{ taskTurn: boolean }> } }) => router.registry.list()[0]!

// The text a reply sent (the first sent message containing `fragment`).
const sentWith = (chat: { sent: Array<{ text: string; opts?: any }> }, fragment: string) => chat.sent.find((s) => s.text.includes(fragment))

// The scheduled task's first prompt, delivered the way the router's spawn path delivers it (origin 'addon').
async function taskStarted(h: Awaited<ReturnType<typeof groupWithSession>>, text = 'summarise the inbox') {
  const m = textFrom(text, { chat: topicChat(THREAD), messageId: tgMsg(11), from: 'remind', origin: 'addon' })
  await send(h.router, h.router.registry.list()[0]!, m, { body: text, meta: {} })
  await flush()
}

const stopHook = (h: { agent: { receive(conn: unknown, msg: unknown): void } }, text: string) =>
  h.agent.receive(new FakeConn(), { t: 'hook', event: 'Stop', claudePid: PID, cwd: PROJ, payload: { last_assistant_message: text } })

const deskPrompt = (h: { agent: { receive(conn: unknown, msg: unknown): void } }) =>
  h.agent.receive(new FakeConn(), { t: 'hook', event: 'UserPromptSubmit', claudePid: PID, cwd: PROJ, payload: { from_channel: false } })

test('a task turn that ends with [SILENT] forwards nothing, and the flag is cleared', async () => {
  const h = await groupWithSession()
  await taskStarted(h)
  assert.equal(onlySession(h.router).taskTurn, true)
  stopHook(h, '[SILENT]')
  await flush()
  assert.equal(sentWith(h.chat, '[SILENT]'), undefined, 'the sentinel is never sent')
  assert.equal(onlySession(h.router).taskTurn, false)
})

test('a task turn that ends with [SILENT] and more words is forwarded', async () => {
  const h = await groupWithSession()
  await taskStarted(h)
  stopHook(h, '[SILENT] and 3 new mails')
  await flush()
  assert.ok(sentWith(h.chat, '[SILENT] and 3 new mails'), 'only an exact [SILENT] is silent')
})

test('[SILENT] after an owner message to the task session is forwarded', async () => {
  const h = await groupWithSession()
  await taskStarted(h)
  await h.chat.inbound(textFrom('and now the mail', { chat: topicChat(THREAD), messageId: tgMsg(12) }))
  await flush()
  stopHook(h, '[SILENT]')
  await flush()
  assert.ok(sentWith(h.chat, '[SILENT]'), 'the owner asked for this turn, so its end is answered')
})

test('[SILENT] in an ordinary session is forwarded', async () => {
  const h = await groupWithSession()
  await h.chat.inbound(textFrom('quick question', { chat: topicChat(THREAD), messageId: tgMsg(11) }))
  await flush()
  stopHook(h, '[SILENT]')
  await flush()
  assert.ok(sentWith(h.chat, '[SILENT]'))
})

test('a desk prompt clears the task turn: a later [SILENT] is forwarded', async () => {
  const h = await groupWithSession()
  await taskStarted(h)
  deskPrompt(h)
  await flush()
  assert.equal(onlySession(h.router).taskTurn, false)
  stopHook(h, '[SILENT]')
  await flush()
  assert.ok(sentWith(h.chat, '[SILENT]'))
})
