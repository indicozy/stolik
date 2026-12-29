// The two callbacks of a chunk group (ChatPort.sendChunks): each text is announced right before it goes out and reported
// with its message id when it is through, so the outbox can record every chunk as it goes.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QueuedChat } from '../src/adapters/chat/queued.ts'
import { ChunkSendError, OutboundQueues } from '../src/brain/outbound-queue.ts'
import type { MessageId } from '../src/brain/chat-types.ts'
import { FakeChat } from './helpers/fakes.ts'
import { FakeQueueClock } from './helpers/queue-clock.ts'

class FailText extends FakeChat {
  failOn: string | null = null
  override async sendText(text: string, opts?: Parameters<FakeChat['sendText']>[1]): Promise<MessageId> {
    if (text === this.failOn) throw new Error('chunk refused')
    return super.sendText(text, opts)
  }
}

function recorder(): { events: string[]; opts: { onChunkStart: (i: number) => void; onChunkSent: (i: number, id: MessageId) => void } } {
  const events: string[] = []
  return { events, opts: { onChunkStart: (i) => events.push(`start ${i}`), onChunkSent: (i, id) => events.push(`sent ${i} ${id}`) } }
}

function queued(inner: FakeChat): QueuedChat {
  return new QueuedChat(inner, '-1001', new OutboundQueues(new FakeQueueClock()))
}

test('the fake chat calls start and sent around each chunk, and the callbacks do not reach the single sends', async () => {
  const chat = new FakeChat()
  const r = recorder()
  const ids = await chat.sendChunks(['c1', 'c2'], { silent: true, ...r.opts })
  assert.deepEqual(r.events, [`start 0`, `sent 0 ${ids[0]}`, `start 1`, `sent 1 ${ids[1]}`])
  assert.deepEqual(chat.sent.map((s) => s.opts), [{ silent: true }, { silent: true }])
})

test('the queue: start right before each chunk, sent after it, nothing for a chunk that never went out', async () => {
  const inner = new FailText()
  inner.failOn = 'c2'
  const r = recorder()
  await assert.rejects(queued(inner).sendChunks(['c1', 'c2', 'c3'], r.opts), (e: unknown) => e instanceof ChunkSendError)
  assert.deepEqual(r.events, ['start 0', `sent 0 ${inner.sent[0].id}`, 'start 1'])
  assert.deepEqual(inner.sent[0].opts, {}, 'the callbacks are not passed to the inner port')
})

test('the queue: a text it splits again is one chunk to the caller: started at its first piece, sent after its last', async () => {
  const inner = new FakeChat({ discord: true })
  const r = recorder()
  const ids = await queued(inner).sendChunks(['a'.repeat(2500), 'tail'], r.opts)
  assert.equal(inner.sent.length, 3, 'the long text went out as two pieces')
  assert.deepEqual(r.events, ['start 0', `sent 0 ${ids[0]}`, 'start 1', `sent 1 ${ids[2]}`])
})

test('a callback that throws does not fail the group', async () => {
  const inner = new FakeChat()
  const boom = (): void => {
    throw new Error('store is gone')
  }
  const ids = await queued(inner).sendChunks(['c1', 'c2'], { onChunkStart: boom, onChunkSent: boom })
  assert.equal(ids.length, 2)
  assert.equal((await new FakeChat().sendChunks(['c1'], { onChunkStart: boom, onChunkSent: boom })).length, 1)
})
