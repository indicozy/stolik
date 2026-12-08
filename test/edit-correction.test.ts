// An edit of a delivered owner message reaches the session that got the original, as a correction (meta edit_of). With
// no live session, or a media-only edit, the owner is told once.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'

const NOTICE = "This edit can't be delivered (its session is gone). Send it again as a new message."

async function withSession(pid = 4300) {
  const h = harness()
  await h.router.start()
  h.platform.dirs.add(`${HOME}/proj`)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd: `${HOME}/proj` })
  await flush()
  return { ...h, conn }
}

test('an edit of a delivered message reaches the same session as a correction with edit_of', async () => {
  const { chat, agent, router } = await withSession()
  await chat.inbound(textFrom('first draft', { messageId: tgMsg(40) }))
  await flush()
  assert.equal(agent.sent.length, 1)
  await chat.inbound(textFrom('final text', { kind: 'edited', messageId: tgMsg(40) }))
  await flush()
  assert.equal(agent.sent.length, 2, 'the edit went to the session')
  const edit = agent.sent[1]
  assert.equal(edit.key, agent.sent[0].key, 'the same session')
  assert.equal(edit.content, '[correction: the owner edited message #' + agent.sent[0].meta.message_id + '; new text below, it replaces the old one]\nfinal text')
  assert.equal(edit.meta.edit_of, agent.sent[0].meta.message_id)
  assert.equal(chat.sent.filter((s) => s.text === NOTICE).length, 0, 'no notice')
  assert.ok(router.deliveredTo.has(tgMsg(40)))
})

test('an edit with no live session is answered with the notice, once', async () => {
  const h = harness()
  await h.router.start()
  await h.chat.inbound(textFrom('changed', { kind: 'edited', messageId: tgMsg(41) }))
  await h.chat.inbound(textFrom('changed again', { kind: 'edited', messageId: tgMsg(41) }))
  await flush()
  assert.equal(h.chat.sent.filter((s) => s.text === NOTICE).length, 1)
  assert.deepEqual(h.agent.sent, [])
})

test('a media-only edit gets the notice, and nothing reaches the session', async () => {
  const { chat, agent } = await withSession(4301)
  await chat.inbound(textFrom('hello', { messageId: tgMsg(42) }))
  await flush()
  await chat.inbound(textFrom('', { kind: 'edited', messageId: tgMsg(42) }))
  await flush()
  assert.equal(chat.sent.filter((s) => s.text === NOTICE).length, 1)
  assert.equal(agent.sent.length, 1, 'only the original was delivered')
})
