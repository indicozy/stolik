// A send of the outbox is not tried again by the chat queue (ChatPort `noRetry`): a try with no known result must go
// back to the outbox, which sends it again with the note of a possible repeat. The queue still keeps the pause of a 429.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QueuedChat } from '../src/adapters/chat/queued.ts'
import { ChatError, type MessageId } from '../src/brain/chat-types.ts'
import { ChunkSendError, OutboundQueues } from '../src/brain/outbound-queue.ts'
import { FakeChat } from './helpers/fakes.ts'
import { FakeQueueClock } from './helpers/queue-clock.ts'

// The first text and the first file are answered with `error`.
class FailsOnce extends FakeChat {
  calls = 0
  private readonly error: ChatError
  constructor(error: ChatError) {
    super()
    this.error = error
  }
  override async sendText(text: string, opts?: Parameters<FakeChat['sendText']>[1]): Promise<MessageId> {
    if (this.calls++ === 0) throw this.error
    return super.sendText(text, opts)
  }
  override async sendFile(path: string, asPhoto: boolean, target?: Parameters<FakeChat['sendFile']>[2]): Promise<MessageId> {
    if (this.calls++ === 0) throw this.error
    return super.sendFile(path, asPhoto, target)
  }
}

function setup(error: ChatError) {
  const inner = new FailsOnce(error)
  const clock = new FakeQueueClock()
  return { inner, clock, tg: new QueuedChat(inner, '-1001', new OutboundQueues(clock)) }
}

const timeout = (): ChatError => new ChatError('other', 'timed out', { transient: true })
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('noRetry: a chunk that timed out is not tried again by the queue; the error goes back to the caller', async () => {
  const { inner, clock, tg } = setup(timeout())
  const p = tg.sendChunks(['c1', 'c2'], { noRetry: true })
  const rejected = assert.rejects(p, (e: unknown) => e instanceof ChunkSendError && /timed out/.test(e.message))
  await clock.advance(120_000)
  await rejected
  assert.equal(inner.calls, 1, 'one call of the port, no second try')
  assert.deepEqual(inner.sent, [])
})

test('noRetry: the same for a file and for a single text', async () => {
  for (const send of [
    (tg: QueuedChat) => tg.sendFile('/x/out.txt', false, { noRetry: true }),
    (tg: QueuedChat) => tg.sendText('one', { noRetry: true }),
  ]) {
    const { inner, clock, tg } = setup(timeout())
    const rejected = assert.rejects(send(tg), /timed out/)
    await clock.advance(120_000)
    await rejected
    assert.equal(inner.calls, 1)
  }
})

test('noRetry: a 429 is given back at once, and the pause it asks for still holds the next send', async () => {
  const { inner, clock, tg } = setup(new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 3000 }))
  await assert.rejects(tg.sendChunks(['c1'], { noRetry: true }), /Too Many Requests/)
  assert.equal(inner.calls, 1)
  const next = tg.sendText('after')
  await tick()
  assert.deepEqual(inner.sent, [], 'the chat is paused')
  await clock.advance(3_000)
  await next
  assert.deepEqual(inner.sent.map((s) => s.text), ['after'])
})

test('noRetry is for the queue: the port inside does not get it; without it the queue tries again as before', async () => {
  const a = setup(timeout())
  const p = a.tg.sendText('c1', { silent: true })
  await a.clock.advance(120_000)
  assert.equal(typeof (await p), 'string', 'tried again and sent')
  assert.equal(a.inner.calls, 2)
  const b = new FakeChat()
  const tg = new QueuedChat(b, '-1001', new OutboundQueues(new FakeQueueClock()))
  await tg.sendChunks(['c1'], { silent: true, noRetry: true })
  await tg.sendFile('/x/out.txt', false, { silent: true, noRetry: true })
  await tg.sendText('t', { silent: true, noRetry: true })
  assert.deepEqual([b.sent[0].opts, b.files[0].target, b.sent[1].opts], [{ silent: true }, { silent: true }, { silent: true }])
})

// ---------- a chunk group and the queue's own retry (no noRetry: the path of config outbox "memory") ----------

// The n-th sendText of the port (from 1) is answered with `error`, once.
class FailsAt extends FakeChat {
  calls = 0
  private readonly at: number
  private readonly error: ChatError
  constructor(at: number, error: ChatError) {
    super()
    this.at = at
    this.error = error
  }
  override async sendText(text: string, opts?: Parameters<FakeChat['sendText']>[1]): Promise<MessageId> {
    if (++this.calls === this.at) throw this.error
    return super.sendText(text, opts)
  }
}

for (const [name, error] of [
  ['a 429', new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 3000 })],
  ['a passing network error', new ChatError('other', 'timed out', { transient: true })],
] as const) {
  test(`a long answer: a chunk the queue tries again after ${name} goes out, and so does the rest, in order and once`, async () => {
    const inner = new FailsAt(2, error)
    const clock = new FakeQueueClock()
    const tg = new QueuedChat(inner, '-1001', new OutboundQueues(clock))
    const p = tg.sendChunks(['c1', 'c2', 'c3'])
    p.catch(() => {})
    await clock.advance(120_000)
    assert.equal((await p).length, 3)
    assert.deepEqual(inner.sent.map((s) => s.text), ['c1', 'c2', 'c3'])
  })
}

test('a chunk that fails for good still stops the chunks behind it', async () => {
  const inner = new FailsAt(2, new ChatError('other', 'Bad Request: chat not found', { status: 400 }))
  const clock = new FakeQueueClock()
  const tg = new QueuedChat(inner, '-1001', new OutboundQueues(clock))
  const p = tg.sendChunks(['c1', 'c2', 'c3'])
  const rejected = assert.rejects(p, (e: unknown) => e instanceof ChunkSendError && e.sentIds.length === 1 && /chat not found/.test(e.message))
  await clock.advance(120_000)
  await rejected
  assert.deepEqual(inner.sent.map((s) => s.text), ['c1'])
  assert.equal(inner.calls, 2, 'the third chunk was never given to the port')
})
