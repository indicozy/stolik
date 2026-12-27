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
import type { InboxRow, IntakeItem, MessagesStore } from '../src/brain/messages-types.ts'
import { makeIntake, openIntake } from '../src/router/intake.ts'
import { parseTgConfig } from '../src/config.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'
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

// Every row of a fresh store, in id order (ids start at 1).
function rowsOf(s: MessagesStore): InboxRow[] {
  const out: InboxRow[] = []
  for (let id = 1; ; id++) {
    const r = s.get(id)
    if (r === null) break
    out.push(r)
  }
  return out
}

// A router with the intake, started. The store and the intake's notices and logs are the test's.
async function routerWith(s: MessagesStore = openMessages(':memory:', { next, now: () => T0 }), group: number | null = null) {
  const made = setup(s)
  const h = harness({ intake: made.intake, groupId: group === null ? null : tgChat(group) })
  await h.router.start()
  return { ...made, ...h }
}

test('through the router: a message is stored, handled, and its row settles as shadow', async () => {
  const { s, chat } = await routerWith()
  await chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  const rows = rowsOf(s)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.state, 'done')
  assert.equal(rows[0]?.outcome, 'shadow')
  assert.notEqual(rows[0]?.settledAt, null)
})

test('through the router: the same update twice is handled once', async () => {
  const { s, calls, chat } = await routerWith()
  await chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  await chat.inbound(textFrom('hello', { messageId: tgMsg(10) }))
  assert.equal(rowsOf(s).length, 1)
  assert.ok(calls.logs.some((l) => l.startsWith('intake: duplicate')), 'the second delivery is dropped as a duplicate')
})

test('through the router: a handler that throws still settles its row, and the error goes on', async () => {
  const { s, chat, router } = await routerWith()
  // The first thing the owner's message does is record its trace: failing there fails the handler.
  ;(router.chatTrace as unknown as { set: () => void }).set = () => {
    throw new Error('handler failed')
  }
  await assert.rejects(chat.inbound(textFrom('hello', { messageId: tgMsg(10) })), /handler failed/)
  const rows = rowsOf(s)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.outcome, 'shadow')
  assert.notEqual(rows[0]?.settledAt, null)
})

test('through the router: an album of three settles three rows', async () => {
  const { s, chat } = await routerWith()
  const album = [10, 11, 12].map((n) => ({ messageId: tgMsg(n), kind: 'photo' as const }))
  await chat.inbound({ ...textFrom('three', { messageId: tgMsg(10) }), kind: 'photo', album })
  const rows = rowsOf(s)
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(row.outcome, 'shadow')
    assert.notEqual(row.settledAt, null)
  }
})

const HOME_GROUP = -1001234567890
test('through the router: a message for a session that is starting settles', async () => {
  const { s, chat, router, agent, platform } = await routerWith(undefined, HOME_GROUP)
  const PROJ = `${process.env.HOME ?? '/home'}/proj`
  platform.dirs.add(PROJ)
  agent.trusted.add(PROJ)
  agent.receive(new FakeConn(), { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  const topic = { kind: 'home' as const, id: tgChat(HOME_GROUP), thread: tgThread(100) }
  await chat.inbound(textFrom('/new', { messageId: tgMsg(60), chat: topic }))
  await flush()
  await chat.inbound(textFrom('next step', { messageId: tgMsg(70), chat: topic }))
  await flush()
  assert.ok(router.spawns.get(PROJ), 'the message is queued for the starting session')
  const row = rowsOf(s).find((r) => r.messageId === tgMsg(70))
  assert.equal(row?.outcome, 'shadow')
  assert.notEqual(row?.settledAt, null)
})

test('through the router: a bad item gives one notice, and the next message is handled', async () => {
  const real = openMessages(':memory:', { next, now: () => T0 })
  let failed = false
  // A proxy: the store's methods run on the real store, and only intake fails once.
  const s = new Proxy(real, {
    get(target, prop) {
      if (prop === 'intake') {
        return (item: IntakeItem, now: number) => {
          if (!failed) {
            failed = true
            throw new TypeError('bad payload')
          }
          return target.intake(item, now)
        }
      }
      const v: unknown = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  }) as MessagesStore
  const { chat, calls } = await routerWith(s)
  await chat.inbound(textFrom('bad', { messageId: tgMsg(10) }))
  await chat.inbound(textFrom('good', { messageId: tgMsg(11) }))
  assert.equal(calls.notices.length, 1)
  const rows = rowsOf(real)
  assert.equal(rows[0]?.state, 'refused')
  assert.equal(rows[1]?.state, 'done')
  assert.equal(rows[1]?.outcome, 'shadow')
})

test('through the router: a tap is stored and settled, and stopping the router closes the store', async () => {
  const { s, chat, router } = await routerWith()
  await chat.callback({ pressId: 'p1', data: 'x', message: tgMsg(1), from: 'tg:1' as never })
  assert.deepEqual(rowsOf(s).map((r) => [r.kind, r.outcome]), [['press', 'shadow']])
  await router.stop()
  assert.throws(() => s.get(1), /not open/)
})

test('config: inbox is "off" by default, "shadow" is accepted, and any other value is refused', () => {
  assert.equal(parseTgConfig({}).inbox, 'off')
  assert.equal(parseTgConfig({ inbox: 'shadow' }).inbox, 'shadow')
  assert.throws(() => parseTgConfig({ inbox: 'on' }))
})
