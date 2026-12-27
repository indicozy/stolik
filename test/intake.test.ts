// The intake: every update gets a unique key and is written to the message store before anything else happens to it.
// Shadow mode: the store never changes what the owner sees, except for a bad item and a disk error.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { MESSAGES_FILE, openMessages } from '../src/adapters/messages-sqlite.ts'
import type { ChatId, MessageId } from '../src/brain/chat-types.ts'
import { next } from '../src/brain/inbox.ts'
import type { IntakeItem, MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake, openIntake } from '../src/router/intake.ts'
import { SESSION, edit, message, press } from './helpers/messages-contract.ts'

const T0 = 1_800_000_000_000
const DM = 'tg:1' as ChatId
const GROUP = 'tg:-1001' as ChatId

function setup(s: MessagesStore = openMessages(':memory:', { next, now: () => T0 })) {
  const calls = { logs: [] as string[], notices: [] as string[], alerts: [] as string[], fatals: [] as string[] }
  const intake = makeIntake(s, {
    now: () => T0,
    log: (m) => calls.logs.push(m),
    notice: (t) => calls.notices.push(t),
    alert: (t) => calls.alerts.push(t),
    fatal: (r) => calls.fatals.push(r),
  })
  return { s, intake, calls }
}

test('the same update twice is one row; a second delivery is handled while open and dropped once settled', () => {
  const { s, intake, calls } = setup()
  const item = message('tg:m:-1001:5', '5')
  assert.equal(intake.intake(item), 'handle')
  assert.equal(intake.intake(item), 'handle')
  assert.equal(s.open().length, 1)
  intake.settle(['tg:m:-1001:5'])
  assert.equal(intake.intake(item), 'drop')
  assert.ok(calls.logs.some((l) => /duplicate/.test(l)))
  assert.equal(s.open().length, 0)
})

test('a message number in a DM and in a group is two rows', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(message('tg:m:1:5', '5', 'hi', DM)), 'handle')
  assert.equal(intake.intake(message('tg:m:-1001:5', '5', 'hi', GROUP)), 'handle')
  const ids = s.open().map((r) => r.id)
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1])
})

test('the same edit update twice is one row', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(edit('tg:e:9', '5', 'first')), 'handle')
  assert.equal(intake.intake(edit('tg:e:9', '5', 'first')), 'handle')
  assert.equal(s.open().length, 1)
})

test('two edits of one message in one second are two rows', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(edit('tg:e:9', '5', 'one')), 'handle')
  assert.equal(intake.intake(edit('tg:e:10', '5', 'two')), 'handle')
  assert.equal(s.open().length, 2)
})

test('a known open press is handled again, and one row is kept', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(press('dc:c:77', '5')), 'handle')
  assert.equal(intake.intake(press('dc:c:77', '5')), 'handle')
  assert.equal(s.open().length, 1)
})

test('a router-made message has an int: key', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(message('int:notes:42', '42')), 'handle')
  assert.equal(s.open()[0]?.intakeKey, 'int:notes:42')
})

test('a bad item is stored as a minimal refused row, gets one notice and is not handled', () => {
  const real = openMessages(':memory:', { next, now: () => T0 })
  let failed = false
  // The store is a class: the wrapper inherits its methods, so they run on the real store's state.
  const s: MessagesStore = Object.assign(Object.create(real), {
    intake(item: IntakeItem, now: number) {
      if (!failed && item.intakeKey === 'tg:m:-1001:6') {
        failed = true
        throw new TypeError('bad payload')
      }
      return real.intake(item, now)
    },
  })
  const { intake, calls } = setup(s)
  assert.equal(intake.intake(message('tg:m:-1001:6', '6', 'bad', GROUP)), 'drop')
  assert.equal(calls.notices.length, 1)
  const row = real.byMessage(GROUP, '6' as MessageId)
  assert.equal(row?.state, 'refused')
  assert.equal(row?.payload && 'text' in row.payload ? row.payload.text : null, '')
})

test('a disk error logs, alerts, is fatal once and handles nothing', () => {
  const real = openMessages(':memory:', { next, now: () => T0 })
  const s: MessagesStore = Object.assign(Object.create(real), {
    intake() {
      throw Object.assign(new Error('database or disk is full'), { errcode: 13 })
    },
  })
  const { intake, calls } = setup(s)
  assert.equal(intake.intake(message('tg:m:-1001:7', '7', 'a', GROUP)), 'drop')
  assert.equal(intake.intake(message('tg:m:-1001:8', '8', 'b', GROUP)), 'drop')
  assert.equal(calls.fatals.length, 1)
  assert.ok(calls.alerts.length >= 1)
  assert.ok(calls.logs.length >= 1)
  assert.equal(real.open().length, 0)
})

test('settling an album of three settles every file row', () => {
  const { s, intake } = setup()
  const keys = ['tg:m:-1001:1', 'tg:m:-1001:2', 'tg:m:-1001:3']
  for (const [i, k] of keys.entries()) {
    assert.equal(intake.intake({ ...message(k, String(i + 1)), albumKey: 'tg:a:1' }), 'handle')
  }
  const ids = s.open().map((r) => r.id)
  assert.equal(ids.length, 3)
  intake.settle(keys)
  for (const id of ids) {
    const row = s.get(id)
    assert.equal(row?.state, 'done')
    assert.equal(row?.outcome, 'shadow')
    assert.notEqual(row?.settledAt, null)
  }
})

test('a message that is only queued (its session is starting) settles as shadow', () => {
  const { s, intake } = setup()
  assert.equal(intake.intake(message('tg:m:-1001:9', '9', 'hi', GROUP)), 'handle')
  const id = s.open()[0]!.id
  s.apply(id, { event: { t: 'prepared' }, set: { prepared: { body: 'hi', meta: {} } } }, T0)
  s.apply(id, { event: { t: 'routed', target: SESSION } }, T0)
  s.wait(id, 'starting', null, T0)
  intake.settle(['tg:m:-1001:9'])
  const row = s.get(id)
  assert.equal(row?.outcome, 'shadow')
  assert.notEqual(row?.settledAt, null)
})

test('off makes no file; shadow opens the store in the state folder', () => {
  const off = mkdtempSync(join(process.env.XDG_STATE_HOME!, 'intake-off-'))
  assert.equal(openIntake('off', off), null)
  assert.equal(existsSync(join(off, MESSAGES_FILE)), false)
  const shadow = mkdtempSync(join(process.env.XDG_STATE_HOME!, 'intake-shadow-'))
  const store = openIntake('shadow', shadow)
  assert.notEqual(store, null)
  assert.equal(existsSync(join(shadow, MESSAGES_FILE)), true)
  store?.close()
})
