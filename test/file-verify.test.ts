// The last check of a file (ChatPort.sendFile `verify`): it runs right before the path is handed to the port, on every
// try. The queue runs it after the wait in the queue and again before its own retry; a port with no queue runs it itself.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QueuedChat } from '../src/adapters/chat/queued.ts'
import { ChatError, type MessageId } from '../src/brain/chat-types.ts'
import { OutboundQueues } from '../src/brain/outbound-queue.ts'
import { withTopicMute } from '../src/router/mute.ts'
import { TracedChat } from '../src/router/traced-chat.ts'
import { FakeChat } from './helpers/fakes.ts'
import { FakeQueueClock } from './helpers/queue-clock.ts'

const FILE = '/home/u/proj/out.txt'

// The file on disk, as the check sees it: `swapped` once it is a link to a refused file.
function disk(): { swapped: boolean; checks: number; verify: () => void } {
  const d = {
    swapped: false,
    checks: 0,
    verify: (): void => {
      d.checks++
      if (d.swapped) throw new Error('refused: the file is not the one the answer named')
    },
  }
  return d
}

function setup(inner: FakeChat) {
  const clock = new FakeQueueClock()
  return { clock, tg: new QueuedChat(inner, '-1001', new OutboundQueues(clock)) }
}

// The first upload hangs until `release` is called: everything behind it waits in the queue.
class SlowFirst extends FakeChat {
  release: () => void = () => {}
  private first = true
  override async sendFile(path: string, asPhoto: boolean, target?: Parameters<FakeChat['sendFile']>[2]): Promise<MessageId> {
    if (this.first) {
      this.first = false
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
    return super.sendFile(path, asPhoto, target)
  }
}

// The first upload is refused with `error`; the queue tries again.
class FailsOnce extends FakeChat {
  calls = 0
  private readonly error: ChatError
  constructor(error: ChatError) {
    super()
    this.error = error
  }
  override async sendFile(path: string, asPhoto: boolean, target?: Parameters<FakeChat['sendFile']>[2]): Promise<MessageId> {
    if (this.calls++ === 0) throw this.error
    return super.sendFile(path, asPhoto, target)
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('the queue: a file that waited in the queue is checked when its turn comes, not when it was handed in', async () => {
  const inner = new SlowFirst()
  const { tg } = setup(inner)
  const d = disk()
  const ahead = tg.sendFile('/home/u/proj/first.txt', false)
  const waiting = tg.sendFile(FILE, false, { verify: d.verify })
  await tick()
  assert.equal(d.checks, 0, 'not checked while it waits')
  d.swapped = true
  inner.release()
  await ahead
  await assert.rejects(waiting, /not the one the answer named/)
  assert.deepEqual(inner.files.map((f) => f.path), ['/home/u/proj/first.txt'], 'the swapped file was not handed to the port')
  assert.equal(d.checks, 1)
})

for (const [name, error] of [
  ['429', new ChatError('rate-limited', 'Too Many Requests', { status: 429, retryAfterMs: 3000 })],
  ['5xx', new ChatError('other', 'Bad Gateway', { status: 502, transient: true })],
] as const) {
  test(`the queue: after a ${name} the queue's own retry checks the file again, and a refusal is final`, async () => {
    const inner = new FailsOnce(error)
    const { clock, tg } = setup(inner)
    const d = disk()
    const p = tg.sendFile(FILE, false, { verify: d.verify })
    const rejected = assert.rejects(p, /not the one the answer named/)
    await tick()
    assert.deepEqual([d.checks, inner.calls], [1, 1], 'the first try passed the check and was refused by the chat')
    d.swapped = true
    await clock.advance(60_000)
    await rejected
    assert.deepEqual([d.checks, inner.calls], [2, 1], 'checked again, and the port was not called a second time')
    assert.deepEqual(inner.files, [])
    await clock.advance(600_000)
    assert.equal(d.checks, 2, 'the refusal is not retried')
  })
}

test('the queue: the check is not passed on to the port inside, and without one the call is as before', async () => {
  const inner = new FakeChat()
  const { tg } = setup(inner)
  const d = disk()
  await tg.sendFile(FILE, false, { silent: true, verify: d.verify })
  await tg.sendFile(FILE, false, { silent: true })
  await tg.sendFile(FILE, false)
  assert.equal(d.checks, 1, 'once per try: the port inside did not run it a second time')
  assert.deepEqual(inner.files.map((f) => f.target), [{ silent: true }, { silent: true }, undefined])
})

test('the trace and mute wrappers pass the check through; a port with no queue runs it itself', async () => {
  for (const wrap of [
    (c: FakeChat) => new TracedChat(c, null),
    (c: FakeChat) => withTopicMute(c, () => false),
    (c: FakeChat) => withTopicMute(new TracedChat(c, null), () => true),
  ]) {
    const inner = new FakeChat()
    const d = disk()
    await wrap(inner).sendFile(FILE, false, { verify: d.verify })
    assert.equal(d.checks, 1)
    d.swapped = true
    await assert.rejects(wrap(inner).sendFile(FILE, false, { verify: d.verify }), /not the one the answer named/)
    assert.equal(inner.files.length, 1, 'the refused file was not sent')
  }
})
