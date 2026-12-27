// The message store contract: every case runs on each backend the store has (':memory:' and a temp file). A case gets a
// `openAt` that opens the store with a given `next` function; file-backed runs also reopen the same folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ButtonPress, ChatId, Inbound, MessageId, ThreadId, UserId } from '../../src/brain/chat-types.ts'
import type {
  InboxEvent, InboxNext, InboxRow, InboxState, InboxStep, InboxView, IntakeItem, MessagesStore, SessionRef,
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

  if (persistent) {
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
