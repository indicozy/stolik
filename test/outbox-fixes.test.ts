// Four rules of the outbox that came out of the review of its first step: the chat queue does not try an outbox send
// again; in strict mode a file waits for its session after a start; a row written in shadow is never sent by a later
// start; the row keeps the kind of the message.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import type { ChatLine } from '../src/brain/chatlog.ts'
import { next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox, OutboxRow } from '../src/brain/messages-types.ts'
import type { ChatLogPort } from '../src/ports.ts'
import { makeIntake } from '../src/router/intake.ts'
import { resumeAtStart } from '../src/router/outbox.ts'
import { FakeConn, HOME, flush, harness } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const FILE = `${PROJ}/out.txt`
const KEY = '4242:start-4242'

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

type Mode = 'memory' | 'shadow' | 'durable'
function setup(outbox: Mode, store: MessagesStore, over: { outboundFiles?: 'strict' } = {}) {
  let h: ReturnType<typeof harness> | null = null
  const quiet = (): void => {}
  const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
  const chatLog = new RecordingLog()
  h = harness({ intake, outbox, chatLog, ...over })
  h.platform.dirs.add(PROJ)
  h.platform.files.set(FILE, { isFile: true, size: 10 })
  return { h, chatLog }
}

function register(h: ReturnType<typeof harness>): FakeConn {
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  return conn
}

// Lets the router's clock run, with its work done between the steps.
async function pass(h: ReturnType<typeof harness>, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1000) {
    h.clock.advance(Math.min(1000, left))
    await flush()
  }
}

function row(over: Partial<NewOutbox> = {}): NewOutbox {
  return {
    idemKey: 'k', bodyKey: 'b', source: 'reply', klass: 'answer', turn: 0, inboxId: null, target: {}, replyTo: null, format: null, level: 'default',
    session: { agent: 'claude', name: 'proj', cwd: PROJ, backendSessionId: null, spawnToken: null, key: KEY },
    writer: 'durable', parts: [{ kind: 'text', body: '[proj] from before' }], ...over,
  }
}

test('fix 1: the outbox asks the chat port not to try its sends again; the old path does not', async () => {
  for (const mode of ['durable', 'shadow', 'memory'] as const) {
    const { h } = setup(mode, openMessages(':memory:', { next }))
    await h.router.start()
    const conn = register(h)
    await flush()
    h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'with a file', kind: 'response', files: [FILE] })
    await flush()
    const asked = [(h.chat.chunkCalls[0].opts as { noRetry?: boolean } | undefined)?.noRetry, (h.chat.files[0].target as { noRetry?: boolean } | undefined)?.noRetry]
    assert.deepEqual(asked, mode === 'durable' ? [true, true] : [undefined, undefined], mode)
  }
})

test('fix 2: strict mode, a file row of before waits for its session after the start, and is sent when the session is back', async () => {
  const store = openMessages(':memory:', { next })
  const { h } = setup('durable', store, { outboundFiles: 'strict' })
  await h.router.start()
  const { id } = store.enqueue(row({ parts: [{ kind: 'file', path: FILE }] }), h.clock.now())
  await resumeAtStart(h.router)
  await flush()
  assert.deepEqual([h.chat.files.length, store.outboxGet(id)?.state], [0, 'pending'], 'not sent and not failed: it waits')
  assert.deepEqual(h.audit.events.filter((e) => e.event === 'refused_file'), [], 'it was not judged yet')
  await pass(h, 20_000)
  assert.equal(store.outboxGet(id)?.settledAt, null, 'still waiting, the rules were not widened meanwhile')
  register(h)
  await pass(h, 61_000)
  assert.deepEqual([h.chat.files.length, store.outboxGet(id)?.state], [1, 'sent'])
})

test('fix 2: a session that is not back 60 s after the start: the file is judged without it and refused for good; other conversations went on', async () => {
  const store = openMessages(':memory:', { next })
  const { h } = setup('durable', store, { outboundFiles: 'strict' })
  await h.router.start()
  h.chat.group = '-1001' as never
  h.router.groupId = '-1001' as never
  const file = store.enqueue(row({ parts: [{ kind: 'file', path: FILE }], target: { dm: true } }), h.clock.now()).id
  const behind = store.enqueue(row({ idemKey: 'k2', target: { dm: true }, parts: [{ kind: 'text', body: '[proj] behind the file' }] }), h.clock.now()).id
  const other = store.enqueue(row({ idemKey: 'k3', parts: [{ kind: 'text', body: '[proj] in the group' }] }), h.clock.now()).id
  await resumeAtStart(h.router)
  await pass(h, 59_000)
  assert.equal(store.outboxGet(file)?.settledAt, null)
  assert.deepEqual([store.outboxGet(other)?.state, store.outboxGet(behind)?.state], ['sent', 'pending'], 'the group went on; the row behind the file waits with it')
  await pass(h, 62_000)
  assert.equal(store.outboxGet(file)?.state, 'failed')
  assert.equal(h.audit.events.filter((e) => e.event === 'refused_file').length, 1)
  assert.equal(h.chat.files.length, 0)
})

test('fix 3: a row written in shadow is ended by the next start in every mode, and never sent', async () => {
  for (const mode of ['durable', 'shadow', 'memory'] as const) {
    const store = openMessages(':memory:', { next })
    const a = setup('shadow', store)
    await a.h.router.start()
    const conn = register(a.h)
    await flush()
    // The router dies inside a send of the old path: the chat has the message, the row was never settled.
    store.partDone = () => {
      throw new Error('killed')
    }
    store.outboxSettle = () => {}
    a.h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'sent by the old path', kind: 'response' })
    await flush()
    delete (store as Partial<MessagesStore>).partDone
    delete (store as Partial<MessagesStore>).outboxSettle
    const left = store.outboxGet(1) as OutboxRow
    assert.deepEqual([left.writer, left.settledAt], ['shadow', null], 'the row says which mode wrote it, and is open')

    const b = setup(mode, store)
    await b.h.router.start()
    await resumeAtStart(b.h.router)
    await pass(b.h, 5_000)
    assert.equal(b.h.chat.sent.filter((m) => m.text.includes('sent by the old path')).length, 0, `${mode}: not sent a second time`)
    assert.equal(store.outboxGet(1)?.state, 'dropped', `${mode}: ended at the start`)
  }
})

test('fix 3: a row with no writer is not sent either; a durable one is', async () => {
  const store = openMessages(':memory:', { next })
  const { h } = setup('durable', store)
  await h.router.start()
  const none = store.enqueue(row({ idemKey: 'a', writer: undefined, parts: [{ kind: 'text', body: '[proj] no writer' }] }), h.clock.now()).id
  const durable = store.enqueue(row({ idemKey: 'b' }), h.clock.now()).id
  await resumeAtStart(h.router)
  await pass(h, 5_000)
  assert.deepEqual(h.chat.sent.map((m) => m.text.replace(/-...\]/, ']')), ['[proj] from before'])
  assert.deepEqual([store.outboxGet(none)?.state, store.outboxGet(durable)?.state], ['pending', 'sent'])
})

test('fix 4: the row keeps the kind, and a row found at a start is logged with it', async () => {
  const store = openMessages(':memory:', { next })
  const a = setup('durable', store)
  await a.h.router.start()
  const conn = register(a.h)
  await flush()
  a.h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: 'a requested one', kind: 'requested' })
  await flush()
  assert.equal(store.outboxGet(1)?.kind, 'requested')
  assert.equal(a.chatLog.lines.filter((l) => l.dir === 'out').at(-1)?.kind, 'requested')

  store.enqueue(row({ kind: 'proactive' }), a.h.clock.now())
  const b = setup('durable', store)
  await b.h.router.start()
  await resumeAtStart(b.h.router)
  await pass(b.h, 2_000)
  assert.equal(b.chatLog.lines.filter((l) => l.dir === 'out').at(-1)?.kind, 'proactive', 'not guessed from the source')
})
