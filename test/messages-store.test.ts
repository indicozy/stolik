// The message store (messages.db): the shared contract on ':memory:' and on a file, then what only a file has: modes,
// the set-aside rules (a newer file, a damaged file), reading it read-only, and the foreign-key rules of pruning.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { MESSAGES_FILE, openMessages } from '../src/adapters/messages-sqlite.ts'
import { fakeNext, message, messagesContract, SESSION, type Backend } from './helpers/messages-contract.ts'

const memory: Backend = {
  openAt: (next, opts) => openMessages(':memory:', { next, ...opts }),
  reset: () => {},
  persistent: false,
}

const STATE_ROOT = process.env.XDG_STATE_HOME as string
let dir = ''
const file: Backend = {
  openAt: (next, opts) => openMessages(dir, { next, ...opts }),
  reset: () => { dir = mkdtempSync(join(STATE_ROOT, 'messages-')) },
  persistent: true,
}

messagesContract('memory', memory)
messagesContract('file', file)

const path = (): string => join(dir, MESSAGES_FILE)
const modeOf = (p: string): number => statSync(p).mode & 0o777

function raw(p: string): DatabaseSync {
  const { DatabaseSync: Db } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => DatabaseSync }
  return new Db(p)
}

test('file: the folder, the file and its -wal and -shm are private (0700, 0600)', () => {
  file.reset()
  const s = openMessages(dir, { next: fakeNext() })
  s.intake(message('k1', 'tg:1'), 100)
  assert.equal(modeOf(dir), 0o700)
  for (const name of [MESSAGES_FILE, `${MESSAGES_FILE}-wal`, `${MESSAGES_FILE}-shm`]) {
    assert.equal(modeOf(join(dir, name)), 0o600, name)
  }
  s.close()
})

test('file: a newer min_reader sets the file aside with its open rows counted, and starts an empty one', () => {
  file.reset()
  const s = openMessages(dir, { next: fakeNext() })
  const a = s.intake(message('k1', 'tg:1'), 100)
  s.apply(a.id, { event: { t: 'prepared' } }, 110)
  s.close()
  const db = raw(path())
  db.exec('UPDATE meta SET min_reader = 2')
  db.close()

  const fresh = openMessages(dir, { next: fakeNext() })
  assert.equal(fresh.notices.length, 1)
  assert.match(fresh.notices[0] ?? '', /1 open/)
  const names = readdirSync(dir)
  assert.ok(names.some((n) => n.startsWith(`${MESSAGES_FILE}.newer-`) && !n.endsWith('-wal') && !n.endsWith('-shm')), names.join(' '))
  assert.equal(fresh.open().length, 0)
  assert.equal(fresh.intake(message('k1', 'tg:1'), 200).fresh, true)
  fresh.close()
})

test('file: a damaged file is set aside, and an empty one starts', () => {
  file.reset()
  writeFileSync(path(), 'this is not a database'.repeat(200))
  const s = openMessages(dir, { next: fakeNext() })
  assert.equal(s.notices.length, 1)
  assert.match(s.notices[0] ?? '', /moved aside/)
  const names = readdirSync(dir)
  assert.ok(names.some((n) => n.startsWith(`${MESSAGES_FILE}.corrupt-`) && !n.endsWith('-wal')), names.join(' '))
  assert.equal(s.intake(message('k1', 'tg:1'), 100).fresh, true)
  s.close()
  assert.ok(existsSync(path()))
})

test('file: a clean file opens with no notices', () => {
  file.reset()
  const s = openMessages(dir, { next: fakeNext() })
  assert.deepEqual(s.notices, [])
  s.close()
})

test('file: read-only open reads the rows and refuses writes', () => {
  file.reset()
  const s = openMessages(dir, { next: fakeNext() })
  const a = s.intake(message('k1', 'tg:1'), 100)
  s.close()
  const ro = openMessages(dir, { next: fakeNext(), readOnly: true })
  assert.equal(ro.get(a.id)?.intakeKey, 'k1')
  assert.throws(() => ro.intake(message('k2', 'tg:2'), 200))
  ro.close()
})

test('file: pruning a settled row nulls the references from other tables', () => {
  file.reset()
  const s = openMessages(dir, { next: fakeNext() })
  const a = s.intake(message('k1', 'tg:1'), 100)
  s.apply(a.id, { event: { t: 'prepared' } }, 110)
  s.apply(a.id, { event: { t: 'routed', target: SESSION } }, 120)
  s.apply(a.id, { event: { t: 'done', outcome: 'ok' } }, 130)
  const db = raw(path())
  db.exec(`INSERT INTO buttons (kind, ref, dm, inbox_id, payload, state, created_at, expires_at)
           VALUES ('ask', 'r1', 0, ${a.id}, '{}', 'live', 1, 2)`)
  db.exec(`INSERT INTO outbox (idem_key, body_key, source, klass, target, inbox_id, state, created_at)
           VALUES ('i', 'b', 'reply', 'answer', '{}', ${a.id}, 'pending', 1)`)
  db.exec(`INSERT INTO outbox_parts (outbox_id, seq, kind, state) VALUES (1, 1, 'text', 'pending')`)
  db.close()

  const counts = s.prune(1000, 500)
  assert.equal(counts.inbox, 1)
  assert.equal(s.get(a.id), null)
  const check = raw(path())
  const btn = check.prepare("SELECT inbox_id FROM buttons WHERE ref = 'r1'").get()
  // outbox.inbox_id has no foreign key in the schema: it keeps its value.
  const out = check.prepare('SELECT inbox_id FROM outbox WHERE idem_key = ?').get('i')
  const parts = check.prepare('SELECT COUNT(*) AS n FROM outbox_parts').get()
  check.close()
  assert.equal(btn?.inbox_id, null)
  assert.equal(out?.inbox_id, 1)
  assert.equal(Number(parts?.n), 1)
  s.close()
})
