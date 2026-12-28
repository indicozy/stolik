// The crash scenarios of the outbox (config outbox "durable"). The child is killed at one of the four outbox points in
// the middle of an answer of three chunks, and started again on the same folder. After that every chunk is in the chat:
// once, or twice for the one chunk that was on its way, and then the second time with the repeat note and the same id.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { REPEAT_NOTE } from '../src/brain/outbox-label.ts'
import { runScenario, type CrashAt, type Report } from './crash/run.ts'

// Three chunks at the fake chat's limit.
const ANSWER = 'a'.repeat(9000)
const LABEL = /^\[proj-replay-([23456789abcdefghjkmnpqrstuvwxyz]{3})\] /

// The sends of the answer's chunks, in the order the chat got them: the id in the label, and whether it is said to be a repeat.
function chunkSends(r: Report): Array<{ mark: string; repeat: boolean }> {
  return r.sent.flatMap((t) => {
    const m = LABEL.exec(t)
    return m ? [{ mark: m[1], repeat: t.slice(m[0].length).startsWith(REPEAT_NOTE) }] : []
  })
}

// What every scenario must show. `twice`: the index of the chunk that is in the chat two times, or null.
function check(r: Report, twice: number | null): void {
  assert.equal(r.signal, 'SIGKILL', 'the first start was killed')
  assert.equal(r.parts.length, 3, 'one row of three parts')
  assert.ok(r.parts.every((p) => p.state === 'sent' && p.rowState === 'sent'), `every part is sent: ${JSON.stringify(r.parts.map((p) => p.state))}`)
  const marks = r.parts.map((p) => p.mark ?? '')
  assert.equal(new Set(marks).size, 3)
  const sends = chunkSends(r)
  const want = marks.flatMap((mark, i) => (i === twice ? [{ mark, repeat: false }, { mark, repeat: true }] : [{ mark, repeat: false }]))
  if (twice === null) {
    // No chunk is there twice. One may carry the note all the same: its send had begun in the store when the router died.
    assert.deepEqual(sends.map((s) => s.mark), marks, 'every chunk once, in order')
    return
  }
  assert.deepEqual(sends, want, 'every chunk once, in order; the one on its way twice, the second time as a repeat with the same id')
}

const scenario = (crashAt: CrashAt, over: { answerAgain?: boolean } = {}) =>
  runScenario({ name: crashAt, updates: [], crashAt, outbox: 'durable', answer: ANSWER, ...over })

test('outbox:after-enqueue: the row is written and nothing is sent; the restart sends every chunk once', async () => {
  const r = await scenario('outbox:after-enqueue')
  check(r, null)
  assert.ok(chunkSends(r).every((s) => !s.repeat), 'nothing was on its way, so nothing is said to be a repeat')
})

test('outbox:part-before-send:2: chunk 2 was begun and not sent; it goes out once, with the repeat note (the row cannot tell)', async () => {
  const r = await scenario('outbox:part-before-send:2')
  check(r, null)
  assert.deepEqual(chunkSends(r).map((s) => s.repeat), [false, true, false])
})

test('outbox:part-after-send:2: chunk 1 once, chunk 2 twice (the second labelled), chunk 3 once', async () => {
  check(await scenario('outbox:part-after-send:2'), 1)
})

test('outbox:after-part-record:2: chunk 2 was recorded before the kill; the restart sends only chunk 3', async () => {
  const r = await scenario('outbox:after-part-record:2')
  check(r, null)
  assert.ok(chunkSends(r).every((s) => !s.repeat))
})

test('outbox:part-after-send:1 and :3: the first and the last chunk are repeated the same way', async () => {
  const [first, last] = await Promise.all([scenario('outbox:part-after-send:1'), scenario('outbox:part-after-send:3')])
  check(first, 0)
  check(last, 2)
})

test('a reply the session gives again after the restart joins the row: no chunk goes out a third time', async () => {
  const r = await scenario('outbox:part-after-send:2', { answerAgain: true })
  check(r, 1)
  assert.equal(r.parts.every((p) => p.outbox === 1), true, 'no second row')
})
