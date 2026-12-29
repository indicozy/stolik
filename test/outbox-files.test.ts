// A file an outbox row names is checked again right before it is sent (config outbox "durable"): the send can come long
// after the row was written, across a restart, and the path may lead to another file by then.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox, OutboxRow } from '../src/brain/messages-types.ts'
import { makeIntake } from '../src/router/intake.ts'
import { resumeAtStart } from '../src/router/outbox.ts'
import { FILE_CHANGED } from '../src/router/send.ts'
import { FakeConn, HOME, flush, harness } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const FILE = `${PROJ}/out.txt`
const SECRET = `${HOME}/.ssh/id_rsa`
const SMALL = { isFile: true, size: 10 }

function setup(store: MessagesStore, outboundFiles?: 'strict') {
  let h: ReturnType<typeof harness> | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  h = harness({ intake, outbox: 'durable', outboundFiles })
  h.platform.dirs.add(PROJ)
  h.platform.files.set(FILE, SMALL)
  h.platform.files.set(SECRET, SMALL)
  return h
}

async function withSession(store: MessagesStore, outboundFiles?: 'strict') {
  const h = setup(store, outboundFiles)
  await h.router.start()
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return { h, conn }
}

// Runs `change` at the moment the answer's text goes out: after the row is written, before its file is sent.
function betweenTextAndFile(h: ReturnType<typeof harness>, change: () => void): void {
  const sendText = h.chat.sendText.bind(h.chat)
  h.chat.sendText = (text, opts) => {
    change()
    return sendText(text, opts)
  }
}

const result = (conn: FakeConn): { ok?: boolean; error?: string } | undefined => conn.sent.find((m) => m.t === 'reply_result')
const refusals = (h: ReturnType<typeof harness>): unknown[] => h.audit.events.filter((e) => e.event === 'refused_file').map((e) => e.reason)

// A row of a router before: an answer of the session with that key, with one file.
function fileRow(key: string, over: Partial<NewOutbox> = {}): NewOutbox {
  return {
    idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key },
    writer: 'durable', parts: [{ kind: 'file', path: FILE }], ...over,
  }
}

test('a file swapped for a link to a refused file between the write and the send is not sent', async () => {
  const store = openMessages(':memory:', { next })
  const { h, conn } = await withSession(store)
  betweenTextAndFile(h, () => h.platform.links.set(FILE, SECRET))
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await flush()
  assert.deepEqual(h.chat.sent.map((m) => m.text.replace(/-...\]/, ']')), ['[proj] here it is', `An answer from proj could not be sent: ${FILE_CHANGED}.`], 'the text went out, and the owner is told of the rest')
  assert.deepEqual(h.chat.files, [], 'the file did not')
  assert.equal(result(conn)?.error, FILE_CHANGED)
  assert.deepEqual(refusals(h), [FILE_CHANGED])
  const row = store.outboxGet(1) as OutboxRow
  assert.equal(row.state, 'failed', 'the row fails for good')
  assert.deepEqual([row.parts[1].state, row.parts[1].mayRepeat], ['pending', false], 'the part is known not to be sent')
})

test('the same across a restart: the row of before names a path that is a link now', async () => {
  const store = openMessages(':memory:', { next })
  const a = await withSession(store)
  const key = String(a.h.router.registry.list()[0].key)
  store.enqueue(fileRow(key), a.h.clock.now())
  const b = await withSession(store)
  b.h.platform.links.set(FILE, SECRET)
  await resumeAtStart(b.h.router)
  await flush()
  assert.deepEqual(b.h.chat.files, [])
  assert.equal(store.outboxGet(1)?.state, 'failed')
  assert.deepEqual(refusals(b.h), [FILE_CHANGED])
})

test('a file that is gone by the time of the send fails the row', async () => {
  const store = openMessages(':memory:', { next })
  const { h, conn } = await withSession(store)
  betweenTextAndFile(h, () => h.platform.files.delete(FILE))
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'here it is', kind: 'response', files: [FILE] })
  await flush()
  assert.deepEqual(h.chat.files, [])
  assert.equal(result(conn)?.error, 'refused: file not found')
  assert.equal(store.outboxGet(1)?.state, 'failed')
})

test('strict mode: with no live session a file in the old session folder is refused; with the session there it is sent', async () => {
  for (const live of [false, true]) {
    const store = openMessages(':memory:', { next })
    const a = await withSession(store, 'strict')
    const key = String(a.h.router.registry.list()[0].key)
    store.enqueue(fileRow(key), a.h.clock.now())
    const h = setup(store, 'strict')
    await h.router.start()
    if (live) h.agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
    await flush()
    await resumeAtStart(h.router)
    await flush()
    // With no session the row waits a minute for it (test/outbox-fixes.test.ts), and is judged without it after that.
    for (let i = 0; !live && i < 13; i++) {
      h.clock.advance(5000)
      await flush()
    }
    assert.equal(h.chat.files.length, live ? 1 : 0, live ? 'the session root allows it' : 'the stored folder is not taken as a root')
    assert.equal(store.outboxGet(1)?.state, live ? 'sent' : 'failed')
    assert.equal(refusals(h).length, live ? 0 : 1)
  }
})

test('an optional image that fails the check is skipped and the message is sent', async () => {
  const store = openMessages(':memory:', { next })
  const { h, conn } = await withSession(store)
  const image = `${PROJ}/shot.png`
  h.platform.files.set(image, SMALL)
  betweenTextAndFile(h, () => h.platform.links.set(image, SECRET))
  h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: `see ${image}`, kind: 'response' })
  await flush()
  assert.equal(result(conn)?.ok, true)
  assert.deepEqual(h.chat.files, [])
  const row = store.outboxGet(1) as OutboxRow
  assert.deepEqual([row.state, row.parts.map((p) => p.state)], ['sent', ['sent', 'skipped']])
})
