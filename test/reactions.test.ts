// The reaction a user sees moves with the session's life (src/router/reactions.ts): a busy delivery is queued (🫡),
// a tool makes it working (✍), a Stop ends it (👌) and starts the queued ones (✍), an idle_prompt ends an idle message.
// Also the addon 'react' request: only a message the addon sent, and only a kind on the list.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { AddonBridge } from '../src/router/addon-bridge.ts'
import { SqliteStore } from '../src/adapters/store-sqlite.ts'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`

function register(h: ReturnType<typeof harness>, cwd: string, pid: number): FakeConn {
  h.platform.dirs.add(cwd)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd })
  return conn
}

test('busy messages are 🫡; a tool makes them ✍; Stop ends them 👌 (the queued ones start at Stop)', async () => {
  const h = harness()
  await h.router.start()
  const conn = register(h, PROJ, 4242)
  await flush()
  h.agent.receive(conn, { t: 'hook', event: 'UserPromptSubmit', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  await h.chat.inbound(textFrom('one', { messageId: tgMsg(10) }))
  await h.chat.inbound(textFrom('two', { messageId: tgMsg(11) }))
  assert.deepEqual(h.chat.reactions, [
    { messageId: tgMsg(10), emoji: '🫡' },
    { messageId: tgMsg(11), emoji: '🫡' },
  ])

  h.agent.receive(conn, { t: 'hook', event: 'PostToolUse', claudePid: 4242, cwd: PROJ, payload: { tool_name: 'Read' } })
  await flush()
  assert.deepEqual(h.chat.reactions.slice(2), [
    { messageId: tgMsg(10), emoji: '✍' },
    { messageId: tgMsg(11), emoji: '✍' },
  ])

  h.agent.receive(conn, { t: 'hook', event: 'Stop', claudePid: 4242, cwd: PROJ, payload: {} })
  await flush()
  assert.deepEqual(h.chat.reactions.slice(4), [
    { messageId: tgMsg(10), emoji: '👌' },
    { messageId: tgMsg(11), emoji: '👌' },
  ])
})

test('an idle message is 👀; idle_prompt ends it 👌', async () => {
  const h = harness()
  await h.router.start()
  const conn = register(h, PROJ, 4242)
  await flush()
  await h.chat.inbound(textFrom('hello', { messageId: tgMsg(20) }))
  await flush()
  assert.deepEqual(h.chat.reactions.at(-1), { messageId: tgMsg(20), emoji: '👀' })

  h.agent.receive(conn, { t: 'hook', event: 'Notification', claudePid: 4242, cwd: PROJ, payload: { notification_type: 'idle_prompt', message: 'Waiting' } })
  await flush()
  assert.deepEqual(h.chat.reactions.at(-1), { messageId: tgMsg(20), emoji: '👌' })
})

// The addon bridge over a fresh database, as test/addon-bridge.test.ts sets it up.
function bridge() {
  const h = harness()
  const dir = mkdtempSync(join(tmpdir(), 'react-'))
  const db = new SqliteStore({ stateDir: join(dir, 'state'), inboxDir: join(dir, 'inbox'), notesDir: join(dir, 'notes') })
  const b = new AddonBridge({ db, weeklyLimitPct: 99, quota: async () => null, now: () => new Date(2026, 10, 14, 15, 0).getTime() })
  b.attach(h.router)
  return { ...h, bridge: b, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('addon react: a message the addon sent gets a kind from the list, and its buttons can be cleared', async () => {
  const b = bridge()
  try {
    const sent = await b.bridge.request('modes', 'send', { text: 'answer' })
    const id = (sent as { messageIds: string[] }).messageIds[0]
    await b.bridge.request('modes', 'react', { messageId: id, kind: 'done', clearButtons: true })
    assert.deepEqual(b.chat.reactions.at(-1), { messageId: tgMsg(1), emoji: '👌' })
    assert.equal(b.chat.clearedKeyboards.at(-1)?.messageId, tgMsg(1))
  } finally {
    b.cleanup()
  }
})

test('addon react: refuses a message the addon did not send, and a kind that is not on the list', async () => {
  const b = bridge()
  try {
    await b.bridge.request('modes', 'send', { text: 'answer' })
    await assert.rejects(() => b.bridge.request('modes', 'react', { messageId: 'tg:999', kind: 'done' }), /not sent by you/)
    await assert.rejects(() => b.bridge.request('modes', 'react', { messageId: 'tg:1', kind: '👍' }), /kind must be one of/)
    await assert.rejects(() => b.bridge.request('modes', 'react', { messageId: 'tg:1', kind: 'queued' }), /kind must be one of/)
    assert.equal(b.chat.reactions.length, 0, 'no reaction was set by the refused requests')
  } finally {
    b.cleanup()
  }
})
