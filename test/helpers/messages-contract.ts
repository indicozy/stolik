// The message store contract: every case runs on each backend the store has (':memory:' and a temp file). A case gets a
// `openAt` that opens the store with a given `next` function; file-backed runs also reopen the same folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ButtonPress, ChatId, Inbound, MessageId, ThreadId, UserId } from '../../src/brain/chat-types.ts'
import type {
  InboxEvent, InboxNext, InboxRow, InboxState, InboxStep, InboxView, IntakeItem, MessagesStore, NewButton, NewOutbox,
  OutboxRow, SessionRef,
} from '../../src/brain/messages-types.ts'

export type OpenOpts = { redact?: (s: string) => string }
export type OpenAt = (next: InboxNext, opts?: OpenOpts) => MessagesStore

// The rules of the fake state machine: from state, on event, to state; settled when the row ends.
const RULES: Array<[InboxState, InboxEvent['t'], InboxState, boolean]> = [
  ['received', 'prepared', 'prepared', false],
  ['prepared', 'routed', 'routed', false],
  ['routed', 'wait', 'waiting', false],
  ['waiting', 'wait', 'waiting', false],
  ['waiting', 'resume', 'routed', false],
  ['routed', 'done', 'done', true],
  ['received', 'drop', 'dropped', true],
  ['received', 'expire', 'expired', true],
  ['received', 'merge', 'merged', true],
]

// A table-driven next: a pair with no rule is refused.
export function fakeNext(): InboxNext {
  return (row: InboxView, e: InboxEvent): InboxStep => {
    const rule = RULES.find(([from, t]) => from === row.state && t === e.t)
    if (!rule) return { ok: false, why: `no rule for ${row.state} on ${e.t}` }
    const [, , to, settled] = rule
    if (e.t === 'wait') return { ok: true, state: to, reason: e.reason, settled }
    return { ok: true, state: to, reason: null, settled }
  }
}

const CHAT = 'tg:-1001' as ChatId
const OTHER_CHAT = 'tg:-1002' as ChatId
const THREAD = 'tg:7' as ThreadId
const OWNER = 'tg:1' as UserId

export function inbound(messageId: string, text = 'hello', chat: ChatId = CHAT, thread: ThreadId | null = null): Inbound {
  return {
    kind: 'text', messageId: messageId as MessageId, text, replyToId: null, replyToText: null, replyQuoted: false,
    forwarded: false, from: 'owner', fromId: OWNER, chat: { kind: 'home', id: chat, thread },
  } as Inbound
}

export function message(key: string, messageId: string, text?: string, chat: ChatId = CHAT, thread: ThreadId | null = null): IntakeItem {
  return { kind: 'message', intakeKey: key, inbound: inbound(messageId, text, chat, thread), albumKey: null }
}

export function edit(key: string, messageId: string, text: string): IntakeItem {
  return { kind: 'edit', intakeKey: key, inbound: inbound(messageId, text), albumKey: null }
}

export function press(key: string, messageId: string): IntakeItem {
  const p = { pressId: key, data: 'x', message: messageId as MessageId, from: OWNER, chat: { kind: 'home', id: CHAT, thread: null } }
  return { kind: 'press', intakeKey: key, press: p as ButtonPress }
}

export const SESSION: SessionRef = {
  agent: 'claude', name: 's', cwd: '/w', backendSessionId: null, spawnToken: 'tok-1', key: null,
}

// A backend: `reset` gives every case an empty store (a new folder for a file); `persistent` is true for a file, where
// reopening keeps the rows.
export type Backend = { openAt: OpenAt; reset(): void; persistent: boolean }

export function outboxMsg(over: Partial<NewOutbox> = {}): NewOutbox {
  return {
    idemKey: 'idem-1', bodyKey: 'body-1', source: 'reply', klass: 'answer', session: SESSION, turn: 1, inboxId: null,
    target: {}, replyTo: null, format: 'markdown', level: 'default', parts: [{ kind: 'text', body: 'hello' }], ...over,
  }
}

export function buttonMsg(over: Partial<NewButton> = {}): NewButton {
  return {
    kind: 'retry', ref: 'r1', messageId: null, dm: false, inboxId: null, outboxId: null, payload: { text: 'again' },
    expiresAt: 10_000, ...over,
  }
}

const hunter = (t: string): string => t.replaceAll('hunter2', '***')

// Checks the store contract on one backend.
export function messagesContract(label: string, { openAt, reset, persistent }: Backend): void {
  const t = (name: string, body: () => void): void => {
    test(`${label}: ${name}`, () => {
      reset()
      body()
    })
  }
  t(`unique intake key returns the same row`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    const b = s.intake(message('k1', 'tg:1'), 200)
    assert.equal(a.fresh, true)
    assert.equal(b.fresh, false)
    assert.equal(b.id, a.id)
    assert.equal(s.open().length, 1)
    s.close()
  })

  t(`a settled row reports settled on a repeat intake`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    assert.equal(a.settled, false)
    s.apply(a.id, { event: { t: 'drop' } }, 150)
    const b = s.intake(message('k1', 'tg:1'), 200)
    assert.deepEqual({ fresh: b.fresh, settled: b.settled, id: b.id }, { fresh: false, settled: true, id: a.id })
    assert.equal(s.get(a.id)?.settledAt, 150)
    s.close()
  })

  t(`a refused apply throws StateError and leaves the row untouched`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    const before = s.get(a.id)
    assert.throws(() => s.apply(a.id, { event: { t: 'done', outcome: 'x' } }, 150), { name: 'StateError' })
    assert.deepEqual(s.get(a.id), before)
    s.close()
  })

  t(`a throw after the state write rolls the whole change back`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.apply(a.id, { event: { t: 'prepared' } }, 110)
    const before = s.get(a.id)
    // A value JSON cannot encode: the column write throws after the state has been written.
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const prepared = circular as unknown as { body: string; meta: Record<string, string> }
    assert.throws(() => s.apply(a.id, { event: { t: 'routed', target: SESSION }, set: { prepared } }, 120), RangeError)
    assert.deepEqual(s.get(a.id), before)
    s.apply(a.id, { event: { t: 'routed', target: SESSION } }, 130)
    s.close()
  })

  t(`apply sets the listed columns with the state`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.apply(a.id, { event: { t: 'prepared' }, set: { prepared: { body: 'b', meta: {} } } }, 110)
    s.apply(a.id, { event: { t: 'routed', target: SESSION }, set: { target: SESSION, spawnToken: 'tok-1', attempts: 2 } }, 120)
    const row = s.get(a.id)
    assert.equal(row?.state, 'routed')
    assert.deepEqual(row?.prepared, { body: 'b', meta: {} })
    assert.deepEqual(row?.target, SESSION)
    assert.equal(row?.attempts, 2)
    assert.equal(row?.updatedAt, 120)
    s.close()
  })

  t(`waits keep a history; a new wait closes the open one`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.apply(a.id, { event: { t: 'prepared' } }, 110)
    s.apply(a.id, { event: { t: 'routed', target: SESSION } }, 120)
    s.wait(a.id, 'not-connected', 'session one', 130)
    s.wait(a.id, 'held', null, 140)
    const row = s.get(a.id)
    assert.equal(row?.state, 'waiting')
    assert.equal(row?.reason, 'held')
    const w = s.waits(a.id)
    assert.deepEqual(w.map((x) => [x.reason, x.detail, x.since, x.endedAt, x.endedBy]), [
      ['not-connected', 'session one', 130, 140, 'event'],
      ['held', null, 140, null, null],
    ])
    s.endWait(a.id, 'owner', 150)
    assert.equal(s.waits(a.id)[1]?.endedBy, 'owner')
    assert.equal(s.waits(a.id)[1]?.endedAt, 150)
    s.endWait(a.id, 'owner', 160)
    assert.equal(s.waits(a.id)[1]?.endedAt, 150)
    s.close()
  })

  t(`due returns old waiting rows that were not asked yet`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.apply(a.id, { event: { t: 'prepared' } }, 110)
    s.apply(a.id, { event: { t: 'routed', target: SESSION } }, 120)
    s.wait(a.id, 'held', null, 1000)
    assert.equal(s.due(2000, 3000).length, 0)
    assert.deepEqual(s.due(5000, 3000).map((r) => r.id), [a.id])
    s.apply(a.id, { event: { t: 'wait', reason: 'held' }, set: { askedAt: 4500 } }, 4500)
    assert.equal(s.due(5000, 3000).length, 0)
    s.close()
  })

  t(`byMessage ignores edits and presses`, () => {
    const s = openAt(fakeNext())
    const m = s.intake(message('k1', 'tg:42'), 100)
    s.intake(edit('k2', 'tg:42', 'changed'), 110)
    s.intake(press('k3', 'tg:42'), 120)
    assert.equal(s.byMessage(CHAT, 'tg:42' as MessageId)?.id, m.id)
    assert.equal(s.byMessage(OTHER_CHAT, 'tg:42' as MessageId), null)
    s.close()
  })

  t(`open and openFor list the unsettled rows by id`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    const b = s.intake(message('k2', 'tg:2', 'x', CHAT, THREAD), 110)
    const c = s.intake(message('k3', 'tg:3', 'y', OTHER_CHAT), 120)
    s.apply(c.id, { event: { t: 'drop' } }, 130)
    assert.deepEqual(s.open().map((r) => r.id), [a.id, b.id])
    assert.deepEqual(s.openFor(`${CHAT}|`).map((r) => r.id), [a.id])
    assert.deepEqual(s.openFor(`${CHAT}|${THREAD}`).map((r) => r.id), [b.id])
    s.close()
  })

  t(`bySpawnToken finds the open rows with the token`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.apply(a.id, { event: { t: 'prepared' } }, 110)
    s.apply(a.id, { event: { t: 'routed', target: SESSION }, set: { spawnToken: 'tok-9' } }, 120)
    assert.deepEqual(s.bySpawnToken('tok-9').map((r) => r.id), [a.id])
    assert.equal(s.bySpawnToken('nope').length, 0)
    s.close()
  })

  t(`setStep writes and clears the step with its time`, () => {
    const s = openAt(fakeNext())
    const a = s.intake(message('k1', 'tg:1'), 100)
    s.setStep(a.id, 'deliver', 105)
    assert.deepEqual([s.get(a.id)?.step, s.get(a.id)?.stepAt], ['deliver', 105])
    s.setStep(a.id, null, 106)
    assert.deepEqual([s.get(a.id)?.step, s.get(a.id)?.stepAt], [null, null])
    s.close()
  })

  t(`prune keeps open rows and removes settled rows with their waits`, () => {
    const s = openAt(fakeNext())
    const open = s.intake(message('k1', 'tg:1'), 100)
    const settled = s.intake(message('k2', 'tg:2'), 100)
    s.apply(settled.id, { event: { t: 'prepared' } }, 110)
    s.apply(settled.id, { event: { t: 'routed', target: SESSION } }, 120)
    s.wait(settled.id, 'held', null, 125)
    s.apply(settled.id, { event: { t: 'resume' } }, 126)
    s.apply(settled.id, { event: { t: 'done', outcome: 'ok' } }, 1000)
    const counts = s.prune(1000 + 500, 500)
    assert.equal(counts.inbox, 0)
    assert.equal(s.get(settled.id)?.id, settled.id)
    const removed = s.prune(1000 + 501, 500)
    assert.equal(removed.inbox, 1)
    assert.equal(s.get(settled.id), null)
    assert.deepEqual(s.waits(settled.id), [])
    assert.deepEqual(s.open().map((r) => r.id), [open.id])
    s.close()
  })

  t(`heartbeat and markStop update the meta row`, () => {
    const s = openAt(fakeNext())
    s.heartbeat(5000)
    assert.equal(s.lastAlive(), 5000)
    s.markStop(true, 6000)
    assert.equal(s.lastAlive(), 6000)
    s.close()
  })

  t(`redaction runs on payload and prepared before the write`, () => {
    const s = openAt(fakeNext(), { redact: (t) => t.replaceAll('hunter2', '***') })
    const a = s.intake(message('k1', 'tg:1', 'my hunter2 pass'), 100)
    s.apply(a.id, { event: { t: 'prepared' }, set: { prepared: { body: 'hunter2', meta: {} } } }, 110)
    const row = s.get(a.id) as InboxRow
    assert.ok(!JSON.stringify(row).includes('hunter2'))
    assert.equal((row.payload as Inbound).text, 'my *** pass')
    assert.equal(row.prepared?.body, '***')
    s.close()
  })

  t(`enqueue writes the row and its parts, and a repeat in the same turn joins`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'one' }, { kind: 'photo', path: '/w/a.png', optional: true }] }), 1000)
    assert.equal(a.joined, false)
    const row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.attempts, row.nextTryAt, row.settledAt], ['pending', 0, null, null])
    assert.deepEqual(row.session, SESSION)
    assert.deepEqual(
      row.parts.map((p) => [p.seq, p.kind, p.body, p.path, p.optional, p.state]),
      [[0, 'text', 'one', null, false, 'pending'], [1, 'photo', null, '/w/a.png', true, 'pending']],
    )
    assert.deepEqual(s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'other' }] }), 1100), { id: a.id, joined: true })
    assert.deepEqual(s.outboxOpen(1100).map((r) => r.id), [a.id])
    s.close()
  })

  t(`a join needs the same session, idem key and turn`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg(), 1000)
    assert.equal(s.enqueue(outboxMsg({ turn: 2 }), 1001).joined, false)
    assert.equal(s.enqueue(outboxMsg({ idemKey: 'idem-2' }), 1002).joined, false)
    const variants: Partial<SessionRef>[] = [
      { agent: 'pi' }, { name: 'other' }, { cwd: '/elsewhere' }, { backendSessionId: 'b-2' }, { spawnToken: 'tok-2' }, { key: 'k-2' },
    ]
    for (const v of variants) {
      const r = s.enqueue(outboxMsg({ session: { ...SESSION, ...v } }), 1003)
      assert.equal(r.joined, false, JSON.stringify(v))
      assert.notEqual(r.id, a.id)
    }
    assert.equal(s.enqueue(outboxMsg(), 1010).id, a.id)
    s.close()
  })

  t(`a sent row joins at 119 s after it ended and not at 121 s`, () => {
    const s = openAt(fakeNext())
    const near = s.enqueue(outboxMsg({ idemKey: 'idem-a' }), 1000)
    const far = s.enqueue(outboxMsg({ idemKey: 'idem-b' }), 1000)
    for (const id of [near.id, far.id]) {
      s.partStart(id, 0, 1001)
      s.partDone(id, 0, 'm1' as MessageId, 10_000)
    }
    assert.deepEqual(s.enqueue(outboxMsg({ idemKey: 'idem-a' }), 129_000), { id: near.id, joined: true })
    assert.equal(s.enqueue(outboxMsg({ idemKey: 'idem-b' }), 131_000).joined, false)
    s.close()
  })

  t(`a failed or dropped row is never joined`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg(), 1000)
    s.outboxSettle(a.id, 'failed', 1001)
    const b = s.enqueue(outboxMsg(), 1002)
    assert.equal(b.joined, false)
    s.outboxSettle(b.id, 'dropped', 1003)
    const c = s.enqueue(outboxMsg(), 1004)
    assert.equal(c.joined, false)
    assert.deepEqual([a.id, b.id, c.id].length, new Set([a.id, b.id, c.id]).size)
    s.close()
  })

  t(`the row is sent when its last part is through, and not before`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'one' }, { kind: 'text', body: 'two' }] }), 1000)
    s.partStart(a.id, 0, 1)
    assert.equal(s.outboxGet(a.id)?.state, 'sending')
    s.partDone(a.id, 0, 'm1' as MessageId, 2)
    let row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.settledAt], ['sending', null])
    assert.deepEqual([row.parts[0]?.state, row.parts[0]?.messageId, row.parts[0]?.sentAt], ['sent', 'm1', 2])
    assert.deepEqual(s.outboxOpen(2).map((r) => r.id), [a.id])
    s.partStart(a.id, 1, 3)
    s.partDone(a.id, 1, 'm2' as MessageId, 4)
    row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.settledAt], ['sent', 4])
    assert.deepEqual(row.parts.map((p) => p.messageId), ['m1', 'm2'])
    assert.deepEqual(s.outboxOpen(4), [])
    s.close()
  })

  t(`a failed part goes back to pending with its error; an unknown part stays unknown`, () => {
    const s = openAt(fakeNext(), { redact: hunter })
    const a = s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'pass hunter2' }] }), 1000)
    assert.equal(s.outboxGet(a.id)?.parts[0]?.body, 'pass ***')
    s.partStart(a.id, 0, 1)
    s.partFail(a.id, 0, 'timeout for hunter2', false, 2)
    let row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.parts[0]?.state, row.parts[0]?.error], ['pending', 'pending', 'timeout for ***'])
    s.partStart(a.id, 0, 3)
    s.partFail(a.id, 0, 'connection reset', true, 4)
    row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.parts[0]?.state, row.parts[0]?.error], ['pending', 'unknown', 'connection reset'])
    assert.throws(() => s.partStart(a.id, 0, 5))
    s.close()
  })

  t(`a retry counts the attempt, and outboxOpen waits for the next try, oldest first`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg({ idemKey: 'idem-a' }), 1000)
    const b = s.enqueue(outboxMsg({ idemKey: 'idem-b' }), 1001)
    s.outboxRetry(a.id, 5000, 'down', 2000)
    const row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.attempts, row.nextTryAt, row.lastError], ['pending', 1, 5000, 'down'])
    assert.deepEqual(s.outboxOpen(4000).map((r) => r.id), [b.id])
    assert.deepEqual(s.outboxOpen(5000).map((r) => r.id), [a.id, b.id])
    s.close()
  })

  t(`outboxSettle ends a row, a settled row is not open, and it cannot end twice`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg(), 1000)
    s.outboxSettle(a.id, 'failed', 1500)
    assert.deepEqual([s.outboxGet(a.id)?.state, s.outboxGet(a.id)?.settledAt], ['failed', 1500])
    assert.deepEqual(s.outboxOpen(9000), [])
    assert.throws(() => s.outboxSettle(a.id, 'sent', 1600))
    s.close()
  })

  t(`partSkip skips an optional part and settles the row when nothing is left`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'a' }, { kind: 'photo', path: '/p.png', optional: true }] }), 1000)
    s.partStart(a.id, 0, 1)
    s.partDone(a.id, 0, 'm1' as MessageId, 2)
    s.partStart(a.id, 1, 3)
    s.partFail(a.id, 1, 'bad image', false, 4)
    s.partSkip(a.id, 1, 5)
    const row = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([row.state, row.settledAt, row.parts[1]?.state], ['sent', 5, 'skipped'])
    const b = s.enqueue(outboxMsg({ idemKey: 'idem-b' }), 1001)
    assert.throws(() => s.partSkip(b.id, 0, 1))
    s.close()
  })

  t(`markUnknownAfterCrash turns sending parts unknown and their rows pending`, () => {
    const s = openAt(fakeNext())
    const a = s.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'a' }, { kind: 'text', body: 'b' }] }), 1000)
    const b = s.enqueue(outboxMsg({ idemKey: 'idem-b' }), 1001)
    s.partStart(a.id, 0, 1)
    s.partStart(b.id, 0, 2)
    assert.equal(s.markUnknownAfterCrash(3), 2)
    const ra = s.outboxGet(a.id) as OutboxRow
    assert.deepEqual([ra.state, ra.parts[0]?.state, ra.parts[1]?.state], ['pending', 'unknown', 'pending'])
    assert.deepEqual([s.outboxGet(b.id)?.state, s.outboxGet(b.id)?.parts[0]?.state], ['pending', 'unknown'])
    assert.equal(s.markUnknownAfterCrash(4), 0)
    s.close()
  })

  t(`a claim wins once, and a finished button is not claimed again`, () => {
    const s = openAt(fakeNext())
    const id = s.button(buttonMsg({ messageId: 'm9' as MessageId }), 1000)
    assert.equal(s.buttonBy('retry', 'r1')?.state, 'live')
    assert.equal(s.claim(id, 'owner', 'press-1', 2000), true)
    assert.equal(s.claim(id, 'owner', 'press-2', 2001), false)
    const claimed = s.buttonBy('retry', 'r1')
    assert.deepEqual([claimed?.state, claimed?.claimedBy, claimed?.pressKey], ['claimed', 'owner', 'press-1'])
    s.finishButton(id, 'retried', 2002)
    assert.deepEqual([s.buttonBy('retry', 'r1')?.state, s.buttonBy('retry', 'r1')?.result], ['done', 'retried'])
    assert.equal(s.claim(id, 'owner', 'press-3', 2003), false)
    assert.equal(s.buttonBy('nope', 'r1'), null)
    s.close()
  })

  t(`a claim needs a button that has not expired; expireButtons returns what it ended`, () => {
    const s = openAt(fakeNext())
    const id = s.button(buttonMsg({ expiresAt: 2000 }), 1000)
    assert.equal(s.claim(id, 'owner', 'press-1', 2000), false)
    const expired = s.expireButtons(2000)
    assert.deepEqual(expired.map((b) => [b.id, b.state]), [[id, 'expired']])
    assert.deepEqual(s.expireButtons(3000), [])
    assert.equal(s.claim(id, 'owner', 'press-2', 3000), false)
    s.close()
  })

  t(`a claim effect runs in the claim's transaction, and a throw undoes both`, () => {
    const s = openAt(fakeNext())
    const inbox = s.intake(message('k1', 'tg:1'), 100)
    const id = s.button(buttonMsg({ inboxId: inbox.id }), 150)
    assert.throws(() => s.claim(id, 'owner', 'press-1', 200, (tx) => {
      tx.apply(inbox.id, { event: { t: 'prepared' } }, 201)
      throw new Error('boom')
    }), /boom/)
    assert.equal(s.buttonBy('retry', 'r1')?.state, 'live')
    assert.equal(s.get(inbox.id)?.state, 'received')
    assert.equal(s.claim(id, 'owner', 'press-2', 300, (tx) => {
      assert.equal(tx.buttonBy('retry', 'r1')?.state, 'claimed')
      tx.apply(inbox.id, { event: { t: 'prepared' } }, 301)
      tx.setStep(inbox.id, 'deliver', 302)
      tx.enqueue(outboxMsg({ inboxId: inbox.id }), 303)
    }), true)
    assert.equal(s.get(inbox.id)?.state, 'prepared')
    assert.equal(s.get(inbox.id)?.step, 'deliver')
    assert.equal(s.outboxOpen(303).length, 1)
    s.close()
  })

  t(`updateButton stores the payload redacted and keeps the state`, () => {
    const s = openAt(fakeNext(), { redact: hunter })
    const id = s.button(buttonMsg(), 1000)
    s.updateButton(id, { text: 'hunter2 again' }, 1001)
    const b = s.buttonBy('retry', 'r1') as NonNullable<ReturnType<MessagesStore['buttonBy']>>
    assert.deepEqual([b.payload, b.state], [{ text: '*** again' }, 'live'])
    s.close()
  })

  t(`prune clears a button's outbox reference, and keeps the open button`, () => {
    const s = openAt(fakeNext())
    const o = s.enqueue(outboxMsg(), 100)
    s.partStart(o.id, 0, 110)
    s.partDone(o.id, 0, 'm1' as MessageId, 200)
    const b = s.button(buttonMsg({ kind: 'outbox', ref: 'o1', outboxId: o.id }), 150)
    assert.deepEqual(s.prune(1000, 500), { inbox: 0, outbox: 1, buttons: 0 })
    assert.equal(s.outboxGet(o.id), null)
    assert.deepEqual([s.buttonBy('outbox', 'o1')?.id, s.buttonBy('outbox', 'o1')?.outboxId, s.buttonBy('outbox', 'o1')?.state], [b, null, 'live'])
    s.close()
  })

  t(`prune clears an outbox row's button reference, and keeps the open row`, () => {
    const s = openAt(fakeNext())
    const b = s.button(buttonMsg({ expiresAt: 300 }), 100)
    s.claim(b, 'owner', 'press-1', 150)
    s.finishButton(b, 'done', 200)
    const o = s.enqueue(outboxMsg({ buttons: b }), 300)
    assert.deepEqual(s.prune(1000, 500), { inbox: 0, outbox: 0, buttons: 1 })
    assert.equal(s.buttonBy('retry', 'r1'), null)
    assert.deepEqual([s.outboxGet(o.id)?.state, s.outboxGet(o.id)?.buttons], ['pending', null])
    s.close()
  })

  if (persistent) {
    t(`a crash in the middle of three parts keeps one sent, one unknown and one pending`, () => {
      const s1 = openAt(fakeNext())
      const a = s1.enqueue(outboxMsg({ parts: [{ kind: 'text', body: 'a' }, { kind: 'text', body: 'b' }, { kind: 'text', body: 'c' }] }), 1000)
      s1.partStart(a.id, 0, 1)
      s1.partDone(a.id, 0, 'm1' as MessageId, 2)
      s1.partStart(a.id, 1, 3)
      const s2 = openAt(fakeNext())
      assert.equal(s2.markUnknownAfterCrash(4), 1)
      const row = s2.outboxGet(a.id) as OutboxRow
      assert.deepEqual([row.state, row.parts.map((p) => p.state)], ['pending', ['sent', 'unknown', 'pending']])
      s2.close()
      s1.close()
    })

    t(`reopen without close keeps the rows`, () => {
      const s1 = openAt(fakeNext())
      const a = s1.intake(message('k1', 'tg:1'), 100)
      s1.apply(a.id, { event: { t: 'prepared' } }, 110)
      const s2 = openAt(fakeNext())
      assert.equal(s2.get(a.id)?.state, 'prepared')
      assert.equal(s2.intake(message('k1', 'tg:1'), 200).fresh, false)
      s2.close()
      s1.close()
    })
  }
}
