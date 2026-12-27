// The message store with the real state rules (brain/inbox.ts): what one change writes besides the state.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { redact } from '../src/brain/common.ts'
import { AUTO_DELIVER_MS, next } from '../src/brain/inbox.ts'
import type { MessagesStore, NewOutbox } from '../src/brain/messages-types.ts'
import { SESSION, message } from './helpers/messages-contract.ts'

const T0 = 1_800_000_000_000
const store = (): MessagesStore => openMessages(':memory:', { next, now: () => T0 })
const PREPARED = { event: { t: 'prepared' }, set: { prepared: { body: 'hello', meta: {} } } } as const

function routed(s: MessagesStore, key = 'k1'): number {
  const { id } = s.intake(message(key, `tg:${key}`), T0)
  s.apply(id, PREPARED, T0)
  s.apply(id, { event: { t: 'routed', target: SESSION } }, T0)
  return id
}

test('routed keeps the target of its event, and handed ends the row', () => {
  const s = store()
  const id = routed(s)
  assert.deepEqual(s.get(id)?.target, SESSION)
  s.setStep(id, 'deliver', T0)
  const row = s.apply(id, { event: { t: 'handed', repeat: false } }, T0 + 5)
  assert.equal(row.settledAt, T0 + 5)
  assert.equal(row.step, null)
  assert.equal(row.isRepeat, false)
  assert.equal(s.open().length, 0)
})

test('send now is kept: the row has late_ok, the wait was ended by the owner, and it is not asked about again', () => {
  const s = store()
  const id = routed(s)
  s.wait(id, 'not-connected', 'proj', T0)
  const late = T0 + AUTO_DELIVER_MS
  assert.deepEqual(s.due(late - 1, AUTO_DELIVER_MS), [])
  assert.deepEqual(s.due(late, AUTO_DELIVER_MS).map((r) => r.id), [id])
  assert.equal(s.apply(id, { event: { t: 'send-now' } }, late).lateOk, true)
  assert.equal(s.waits(id)[0]?.endedBy, 'owner')
  s.wait(id, 'not-connected', null, late + 1)
  assert.deepEqual(s.due(late + 2, AUTO_DELIVER_MS), [])
  assert.equal(s.apply(id, { event: { t: 'resume' } }, late + 60_000).state, 'routed')
})

test('patch records that the owner was asked: the state and the wait stay, and the row is not due again', () => {
  const s = store()
  const id = routed(s)
  s.wait(id, 'not-connected', null, T0)
  const late = T0 + AUTO_DELIVER_MS
  const row = s.patch(id, { askedAt: late }, late)
  assert.deepEqual([row.state, row.reason, row.askedAt], ['waiting', 'not-connected', late])
  assert.equal(s.waits(id).length, 1)
  assert.deepEqual(s.due(late + 1, AUTO_DELIVER_MS), [])
  assert.throws(() => s.patch(999, { askedAt: 1 }, late), /no inbox row/)
})

test('the 10 minutes count from the arrival of the message, not from the last wait', () => {
  const s = store()
  const id = routed(s)
  s.wait(id, 'quota', null, T0 + AUTO_DELIVER_MS - 1000)
  assert.equal(s.due(T0 + AUTO_DELIVER_MS, AUTO_DELIVER_MS).length, 1)
})

test('a restart in the middle of a hand-over marks the row as a possible repeat, also when it then waits as stale', () => {
  for (const [at, state] of [[T0 + 1000, 'routed'], [T0 + 2 * AUTO_DELIVER_MS, 'waiting']] as const) {
    const s = store()
    const id = routed(s)
    s.setStep(id, 'deliver', T0)
    const row = s.apply(id, { event: { t: 'restart', now: at, gap: false } }, at)
    assert.equal(row.state, state)
    assert.equal(row.isRepeat, true)
    assert.equal(s.waits(id).length, state === 'waiting' ? 1 : 0, 'a stale row has its wait in the history')
  }
})

test('an interrupted command keeps its step, so the owner can be asked about it', () => {
  const s = store()
  const { id } = s.intake(message('c', 'tg:9'), T0)
  s.apply(id, PREPARED, T0)
  s.setStep(id, 'command:/close', T0)
  const row = s.apply(id, { event: { t: 'restart', now: T0 + 1, gap: false } }, T0 + 1)
  assert.equal(row.reason, 'interrupted')
  assert.equal(row.step, 'command:/close')
})

const answer = (over: Partial<NewOutbox> = {}): NewOutbox => ({
  idemKey: 'i', bodyKey: 'b', source: 'reply', klass: 'answer', session: SESSION, turn: 1, inboxId: null, target: {},
  replyTo: null, format: null, level: 'default', parts: [{ kind: 'text', body: 'hi' }], ...over,
})

test('a part that may have arrived is sent again and keeps the repeat mark through a later plain failure', () => {
  const s = store()
  const { id } = s.enqueue(answer(), T0)
  const part = () => s.outboxGet(id)?.parts[0]
  s.partStart(id, 0, T0)
  s.partFail(id, 0, 'refused', false, T0)
  assert.deepEqual([part()?.state, part()?.mayRepeat], ['pending', false])
  s.partStart(id, 0, T0)
  assert.equal(s.markUnknownAfterCrash(T0), 1)
  assert.deepEqual([part()?.state, part()?.mayRepeat], ['unknown', true])
  s.partStart(id, 0, T0)
  s.partFail(id, 0, 'refused', false, T0)
  assert.deepEqual([part()?.state, part()?.mayRepeat], ['pending', true])
  s.partStart(id, 0, T0)
  s.partDone(id, 0, 'tg:77' as never, T0)
  assert.equal(s.outboxGet(id)?.state, 'sent')
})

test('the path of a file is kept as it is, also when it looks like a secret', () => {
  const s = openMessages(':memory:', { next, now: () => T0, redact: (t) => t.replaceAll('hunter22', '[REDACTED]') })
  const { id } = s.enqueue(answer({ parts: [{ kind: 'file', path: '/w/hunter22.png' }, { kind: 'text', body: 'hunter22' }] }), T0)
  assert.deepEqual(s.outboxGet(id)?.parts.map((p) => p.path ?? p.body), ['/w/hunter22.png', '[REDACTED]'])
  assert.throws(() => s.enqueue(answer({ idemKey: 'none', parts: [] }), T0), /needs a part/)
})

test('a tap that was cut off is found after a start, and can be ended', () => {
  const s = store()
  const make = (ref: string) => s.button({ kind: 'route', ref, messageId: null, dm: false, inboxId: null, outboxId: null, payload: {}, expiresAt: T0 + 1000 }, T0)
  const [a, b] = [make('a'), make('b')]
  s.claim(a, 'start', 'tg:c:1', T0)
  assert.deepEqual(s.claimedButtons().map((x) => [x.id, x.claimedBy]), [[a, 'start']])
  s.voidButton(a, T0 + 1)
  s.voidButton(b, T0 + 1)
  assert.deepEqual(s.claimedButtons(), [])
  assert.equal(s.claim(b, 'start', 'tg:c:2', T0 + 2), false)
})

test('a failed write inside an effect leaves nothing behind when the effect goes on', () => {
  const s = store()
  const id = routed(s)
  const b = s.button({ kind: 'route', ref: 'n', messageId: null, dm: false, inboxId: id, outboxId: null, payload: {}, expiresAt: T0 + 1000 }, T0)
  const circular: Record<string, unknown> = {}
  circular.self = circular
  assert.equal(s.claim(b, 'send', 'tg:c:3', T0, (tx) => {
    assert.throws(() => tx.apply(id, { event: { t: 'handed', repeat: false }, set: { prepared: circular as never } }, T0))
  }), true)
  assert.equal(s.get(id)?.state, 'routed')
  assert.equal(s.buttonBy('route', 'n')?.state, 'claimed')
})

test('merge keeps the lead row, done and refuse keep their outcome', () => {
  const s = store()
  const lead = s.intake(message('a1', 'tg:1'), T0).id
  const part = s.intake(message('a2', 'tg:2'), T0).id
  assert.equal(s.apply(part, { event: { t: 'merge', into: lead } }, T0).mergedInto, lead)
  s.apply(lead, PREPARED, T0)
  assert.equal(s.apply(lead, { event: { t: 'refuse', reason: 'too large' } }, T0).outcome, 'too large')
})

test('redaction keeps the row readable: a secret next to quotes, commas and brackets', () => {
  const secret = 'abcdefgh12345678'
  const s = openMessages(':memory:', { next, now: () => T0, redact: (t) => redact(t, [secret]).replace(/password=\S+/g, '[REDACTED]') })
  const text = `say "password=${secret}", then {go}`
  const { id } = s.intake(message('r', 'tg:5', text), T0)
  const got = (s.get(id)?.payload as { text: string }).text
  assert.ok(!got.includes(secret))
  assert.match(got, /then \{go\}$/)
})
