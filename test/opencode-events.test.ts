// SSE reader and turn tracker for the opencode event stream. The fixtures follow the probed turn sequence
// (enqueued → started → text.ended → step.ended → usage.updated → succeeded).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EVENT_TYPES, TurnTracker, parseSse, type OcEvent, type TurnFact } from '../src/adapters/agent/opencode-events.ts'

const ev = (type: string, data: Record<string, unknown>): OcEvent => ({ type, data })
const frame = (e: OcEvent): string => `data: ${JSON.stringify(e)}\n\n`

const enqueued = (sid: string, inboxID: string, text: string) =>
  ev('session.inbox.enqueued', { sessionID: sid, inboxID, text })
const delivered = (sid: string, inboxID: string) => ev('session.inbox.delivered', { sessionID: sid, inboxID })
const started = (sid: string) => ev('session.execution.started', { sessionID: sid })
const textEnded = (sid: string, text: string) => ev('session.text.ended', { sessionID: sid, text })
const stepEnded = (sid: string) => ev('session.step.ended', { sessionID: sid })
const usage = (sid: string) => ev('session.usage.updated', { sessionID: sid, tokens: { input: 12, output: 2 }, cost: 0 })
const succeeded = (sid: string) => ev('session.execution.succeeded', { sessionID: sid })
const failed = (sid: string, message: string) => ev('session.execution.failed', { sessionID: sid, error: { message } })

// Feeds events to the tracker in order and collects the facts.
function run(t: TurnTracker, events: OcEvent[]): TurnFact[] {
  return events.flatMap((e) => t.feed(e))
}

test('parseSse: a chunk split at any point gives the same events', () => {
  const stream =
    frame(enqueued('ses_1', 'inb_1', 'Reply with ok.')) +
    frame(started('ses_1')) +
    frame(textEnded('ses_1', 'ok.')) +
    frame(succeeded('ses_1'))
  const whole = parseSse(stream, '')
  assert.equal(whole.events.length, 4)
  assert.equal(whole.carry, '')
  for (let i = 0; i <= stream.length; i++) {
    const first = parseSse(stream.slice(0, i), '')
    const second = parseSse(stream.slice(i), first.carry)
    assert.deepEqual([...first.events, ...second.events], whole.events, `split at ${i}`)
    assert.equal(second.carry, '', `split at ${i}`)
  }
})

test('parseSse: an event waits in carry until its blank line arrives', () => {
  const body = `data: ${JSON.stringify(started('ses_1'))}\n`
  const partial = parseSse(body, '')
  assert.deepEqual(partial.events, [])
  const done = parseSse('\n', partial.carry)
  assert.deepEqual(done.events, [started('ses_1')])
})

test('parseSse: heartbeat comment lines and blank keep-alives are ignored', () => {
  const r = parseSse(': ping\n\n:\n\n' + frame(started('ses_1')) + ': ping\n', '')
  assert.deepEqual(r.events, [started('ses_1')])
  assert.equal(r.carry, ': ping\n')
})

test('parseSse: bad JSON is skipped and the next event still comes through', () => {
  const r = parseSse('data: {oops\n\n' + frame(started('ses_1')), '')
  assert.deepEqual(r.events, [started('ses_1')])
})

test('probed sequence gives prompted(own) → started → ended(text)', () => {
  const t = new TurnTracker()
  t.markOwn('inb_1')
  const stream =
    frame(enqueued('ses_1', 'inb_1', 'Reply with ok.')) +
    frame(started('ses_1')) +
    frame(textEnded('ses_1', 'ok.')) +
    frame(stepEnded('ses_1')) +
    frame(usage('ses_1')) +
    frame(succeeded('ses_1'))
  const { events } = parseSse(stream, '')
  const facts = run(t, events)
  assert.deepEqual(facts, [
    { kind: 'prompted', sessionId: 'ses_1', own: true },
    { kind: 'started', sessionId: 'ses_1' },
    { kind: 'ended', sessionId: 'ses_1', text: 'ok.', own: true, ownQueued: false },
  ])
})

test('own prompt with inbox.delivered before started gives own: true', () => {
  const t = new TurnTracker()
  t.markOwn('inb_1')
  const facts = run(t, [
    enqueued('ses_1', 'inb_1', 'hi'),
    delivered('ses_1', 'inb_1'),
    started('ses_1'),
    textEnded('ses_1', 'hi.'),
    succeeded('ses_1'),
  ])
  assert.deepEqual(facts[2], { kind: 'ended', sessionId: 'ses_1', text: 'hi.', own: true, ownQueued: false })
})

test('two sessions interleaved keep their own text', () => {
  const t = new TurnTracker()
  const facts = run(t, [
    started('ses_a'),
    started('ses_b'),
    textEnded('ses_a', 'from a'),
    textEnded('ses_b', 'from b'),
    succeeded('ses_b'),
    succeeded('ses_a'),
  ])
  assert.deepEqual(facts, [
    { kind: 'started', sessionId: 'ses_a' },
    { kind: 'started', sessionId: 'ses_b' },
    { kind: 'ended', sessionId: 'ses_b', text: 'from b', own: false, ownQueued: false },
    { kind: 'ended', sessionId: 'ses_a', text: 'from a', own: false, ownQueued: false },
  ])
})

test('failure gives a failed fact with the error message', () => {
  const t = new TurnTracker()
  const facts = run(t, [started('ses_1'), failed('ses_1', '429 Insufficient balance')])
  assert.deepEqual(facts[1], { kind: 'failed', sessionId: 'ses_1', message: '429 Insufficient balance' })
})

test('a desk turn that ends while an own prompt waits: own false, ownQueued true; next turn own true', () => {
  const t = new TurnTracker()
  t.markOwn('own_1')
  const facts = run(t, [
    // a desk turn is running
    enqueued('ses_1', 'desk_1', 'desk prompt'),
    started('ses_1'),
    // our prompt joins the queue behind it
    enqueued('ses_1', 'own_1', 'our prompt'),
    textEnded('ses_1', 'desk answer'),
    succeeded('ses_1'),
    // our prompt runs in the next turn
    started('ses_1'),
    textEnded('ses_1', 'our answer'),
    succeeded('ses_1'),
  ])
  assert.deepEqual(facts, [
    { kind: 'prompted', sessionId: 'ses_1', own: false },
    { kind: 'started', sessionId: 'ses_1' },
    { kind: 'prompted', sessionId: 'ses_1', own: true },
    { kind: 'ended', sessionId: 'ses_1', text: 'desk answer', own: false, ownQueued: true },
    { kind: 'started', sessionId: 'ses_1' },
    { kind: 'ended', sessionId: 'ses_1', text: 'our answer', own: true, ownQueued: false },
  ])
})

test('interrupted turn gives a failed fact with message interrupted', () => {
  const t = new TurnTracker()
  const facts = run(t, [started('ses_1'), ev('session.execution.interrupted', { sessionID: 'ses_1' })])
  assert.deepEqual(facts[1], { kind: 'failed', sessionId: 'ses_1', message: 'interrupted' })
})

test('a cancelled own prompt is no longer pending, so the next turn is not own', () => {
  const t = new TurnTracker()
  t.markOwn('own_1')
  const facts = run(t, [
    enqueued('ses_1', 'own_1', 'x'),
    ev('session.inbox.cancelled', { sessionID: 'ses_1', inboxID: 'own_1' }),
    started('ses_1'),
    succeeded('ses_1'),
  ])
  assert.deepEqual(facts[2], { kind: 'ended', sessionId: 'ses_1', text: null, own: false, ownQueued: false })
})

test('prompt POST answers after its start: markOwn during the turn still gives own: true', () => {
  const t = new TurnTracker()
  const facts = run(t, [enqueued('ses_1', 'inb_1', 'x'), started('ses_1')])
  t.markOwn('inb_1')
  facts.push(...run(t, [textEnded('ses_1', 'ok.'), succeeded('ses_1')]))
  assert.deepEqual(facts[2], { kind: 'ended', sessionId: 'ses_1', text: 'ok.', own: true, ownQueued: false })
})

test('a prompt delivered during the turn, whose POST answers late: markOwn backfills own: true', () => {
  const t = new TurnTracker()
  const facts = run(t, [started('ses_1'), delivered('ses_1', 'inb_9')])
  t.markOwn('inb_9')
  facts.push(...run(t, [succeeded('ses_1')]))
  assert.deepEqual(facts[1], { kind: 'ended', sessionId: 'ses_1', text: null, own: true, ownQueued: false })
})

test('prompt POST answers before its start: markOwn while queued still gives own: true', () => {
  const t = new TurnTracker()
  const facts = run(t, [enqueued('ses_1', 'inb_1', 'x')])
  t.markOwn('inb_1')
  facts.push(...run(t, [started('ses_1'), succeeded('ses_1')]))
  assert.deepEqual(facts[1], { kind: 'started', sessionId: 'ses_1' })
  assert.deepEqual(facts[2], { kind: 'ended', sessionId: 'ses_1', text: null, own: true, ownQueued: false })
})

test('session.deleted gives gone and drops that session queue', () => {
  const t = new TurnTracker()
  t.markOwn('own_1')
  run(t, [enqueued('ses_1', 'own_1', 'x')])
  const facts = run(t, [ev('session.deleted', { sessionID: 'ses_1' }), succeeded('ses_1')])
  assert.deepEqual(facts, [
    { kind: 'gone', sessionId: 'ses_1' },
    { kind: 'ended', sessionId: 'ses_1', text: null, own: false, ownQueued: false },
  ])
})

test('own-id set keeps the newest 200 ids', () => {
  const t = new TurnTracker()
  for (let i = 0; i < 201; i++) t.markOwn(`inb_${i}`)
  assert.deepEqual(run(t, [enqueued('ses_1', 'inb_0', 'old')]), [{ kind: 'prompted', sessionId: 'ses_1', own: false }])
  assert.deepEqual(run(t, [enqueued('ses_1', 'inb_200', 'new')]), [{ kind: 'prompted', sessionId: 'ses_1', own: true }])
})

test('unrelated and sessionless events give no facts', () => {
  const t = new TurnTracker()
  assert.deepEqual(run(t, [usage('ses_1'), stepEnded('ses_1'), ev('session.execution.started', {})]), [])
})

test('EVENT_TYPES lists the tracker events and the permission and form events', () => {
  for (const type of ['session.inbox.enqueued', 'session.execution.succeeded', 'session.deleted', 'permission.asked', 'form.cancelled', 'session.created']) {
    assert.ok(EVENT_TYPES.includes(type), type)
  }
})
