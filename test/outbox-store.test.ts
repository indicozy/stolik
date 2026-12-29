// The visible id of an outbox part (`mark`, schema 2 of messages.db): made by enqueue, unique among the parts of the last
// seven days, and added to a file of the build before without closing that file to it.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MARK_KEEP_MS, MESSAGES_FILE, openMessages } from '../src/adapters/messages-sqlite.ts'
import { next } from '../src/brain/inbox.ts'
import type { NewOutbox } from '../src/brain/messages-types.ts'
import { SESSION } from './helpers/messages-contract.ts'

const T0 = 1_800_000_000_000
const answer = (over: Partial<NewOutbox> = {}): NewOutbox => ({
  idemKey: 'i', bodyKey: 'b', source: 'reply', klass: 'answer', session: SESSION, turn: 1, inboxId: null, target: {},
  replyTo: null, format: null, level: 'default', parts: [{ kind: 'text', body: 'hi' }], ...over,
})
// A generator that gives the listed marks in order, then repeats the last one.
function marks(...list: string[]): () => string {
  let i = 0
  return () => list[Math.min(i++, list.length - 1)]
}

test('every part gets a mark of three symbols of the chat id alphabet', () => {
  const s = openMessages(':memory:', { next, now: () => T0 })
  const { id } = s.enqueue(answer({ parts: [{ kind: 'text', body: 'a' }, { kind: 'text', body: 'b' }, { kind: 'file', path: '/x' }] }), T0)
  const got = s.outboxGet(id)?.parts.map((p) => p.mark) ?? []
  assert.equal(got.length, 3)
  for (const m of got) assert.match(m ?? '', /^[23456789abcdefghjkmnpqrstuvwxyz]{3}$/)
  assert.equal(new Set(got).size, 3, 'the parts of one row differ')
})

test('a mark that a part of the last seven days has is not given again; an older one is', () => {
  const s = openMessages(':memory:', { next, now: () => T0, mark: marks('aaa', 'aaa', 'bbb', 'aaa', 'aaa') })
  const first = s.enqueue(answer({ idemKey: 'one' }), T0)
  const second = s.enqueue(answer({ idemKey: 'two' }), T0 + MARK_KEEP_MS - 1)
  const third = s.enqueue(answer({ idemKey: 'three' }), T0 + MARK_KEEP_MS + 1)
  assert.equal(s.outboxGet(first.id)?.parts[0].mark, 'aaa')
  assert.equal(s.outboxGet(second.id)?.parts[0].mark, 'bbb', 'the clash was tried again')
  assert.equal(s.outboxGet(third.id)?.parts[0].mark, 'aaa', 'the first row is over seven days old now')
})

test('a generator that only ever gives one mark does not hang the write', () => {
  const s = openMessages(':memory:', { next, now: () => T0, mark: () => 'zzz' })
  s.enqueue(answer({ idemKey: 'one' }), T0)
  const { id } = s.enqueue(answer({ idemKey: 'two' }), T0)
  assert.equal(s.outboxGet(id)?.parts[0].mark, 'zzz', 'after the tries the clash is taken: an id that repeats is better than no row')
})

test('a version 1 file opens, gains the column, and stays open to the build before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stolik-outbox-v1-'))
  try {
    // A version 1 file: today's schema without the column, with a row the build before wrote.
    const made = openMessages(dir, { next })
    made.close()
    const path = join(dir, MESSAGES_FILE)
    const v1 = new DatabaseSync(path)
    v1.exec('ALTER TABLE outbox_parts DROP COLUMN mark')
    v1.exec('UPDATE meta SET schema_version = 1')
    v1.exec(`INSERT INTO outbox (idem_key, body_key, source, klass, target, state, attempts, created_at)
             VALUES ('old', 'b', 'reply', 'answer', '{}', 'pending', 0, ${T0})`)
    v1.exec("INSERT INTO outbox_parts (outbox_id, seq, kind, body, optional, state) VALUES (1, 0, 'text', 'before', 0, 'pending')")
    v1.close()

    const s = openMessages(dir, { next, now: () => T0 })
    assert.deepEqual(s.notices, [], 'the file was not set aside')
    assert.equal(s.outboxGet(1)?.parts[0].mark, null, 'a part of the build before has no mark')
    const { id } = s.enqueue(answer(), T0)
    assert.match(s.outboxGet(id)?.parts[0].mark ?? '', /^.{3}$/)
    s.close()

    const db = new DatabaseSync(path, { readOnly: true })
    const meta = db.prepare('SELECT schema_version AS v, min_reader AS r FROM meta').get() as { v: number; r: number }
    db.close()
    assert.deepEqual([Number(meta.v), Number(meta.r)], [2, 1], 'schema 2, and a reader of schema 1 may still open it')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a new file says schema 2 and min_reader 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stolik-outbox-v2-'))
  try {
    openMessages(dir, { next }).close()
    const db = new DatabaseSync(join(dir, MESSAGES_FILE), { readOnly: true })
    const meta = db.prepare('SELECT schema_version AS v, min_reader AS r FROM meta').get() as { v: number; r: number }
    db.close()
    assert.deepEqual([Number(meta.v), Number(meta.r)], [2, 1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a read-only look at a version 1 file reads its parts without a mark', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stolik-outbox-ro-'))
  try {
    const made = openMessages(dir, { next, now: () => T0 })
    const { id } = made.enqueue(answer(), T0)
    made.close()
    const v1 = new DatabaseSync(join(dir, MESSAGES_FILE))
    v1.exec('ALTER TABLE outbox_parts DROP COLUMN mark')
    v1.close()
    const ro = openMessages(dir, { next, readOnly: true })
    assert.equal(ro.outboxGet(id)?.parts[0].mark, null)
    ro.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
