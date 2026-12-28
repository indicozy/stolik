// The keep-warm reader: the cache-tax store under a fake home folder. A missing file, bad JSON or a bad value is null.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keepwarmUntil } from '../src/adapters/keepwarm.ts'

const SID = 'abc-123_X'

function withHome(files: Record<string, string>, fn: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), 'keepwarm-test-'))
  try {
    const dir = join(home, '.claude', 'plugins', 'store')
    mkdirSync(dir, { recursive: true })
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
    fn(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test('keepwarmUntil reads the deadline of the session from the cache-tax store', () => {
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: 1_700_000_000_000, 'deadline:other': 5 }) }, (home) => {
    assert.equal(keepwarmUntil(home, SID), 1_700_000_000_000)
    assert.equal(keepwarmUntil(home, 'other'), 5)
  })
})

test('keepwarmUntil is null when there is no store, no key, or the file is not JSON', () => {
  withHome({}, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': JSON.stringify({ 'deadline:nope': 1 }) }, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': '{ not json' }, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': '[1,2]' }, (home) => assert.equal(keepwarmUntil(home, SID), null))
})

test('keepwarmUntil ignores a bad value: a string, zero, a negative, null', () => {
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: '123' }) }, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: 0 }) }, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: -5 }) }, (home) => assert.equal(keepwarmUntil(home, SID), null))
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: null }) }, (home) => assert.equal(keepwarmUntil(home, SID), null))
})

test('keepwarmUntil takes the latest deadline across store files, and skips other files', () => {
  withHome({
    'cache-tax_a.json': JSON.stringify({ [`deadline:${SID}`]: 100 }),
    'cache-tax_b.json': JSON.stringify({ [`deadline:${SID}`]: 300 }),
    'other_c.json': JSON.stringify({ [`deadline:${SID}`]: 900 }),
  }, (home) => assert.equal(keepwarmUntil(home, SID), 300))
})

test('keepwarmUntil refuses a session id that is not the hooks shape, and never reads a path from it', () => {
  withHome({ 'cache-tax_main.json': JSON.stringify({ 'deadline:../x': 1, [`deadline:${SID}`]: 2 }) }, (home) => {
    assert.equal(keepwarmUntil(home, null), null)
    assert.equal(keepwarmUntil(home, ''), null)
    assert.equal(keepwarmUntil(home, '../x'), null)
    assert.equal(keepwarmUntil(home, 'a/b'), null)
    assert.equal(keepwarmUntil(home, 'x'.repeat(129)), null)
  })
})

test('keepwarmUntil ignores a deadline more than 168 h + 5 min ahead, and keeps one just inside', () => {
  const NOW = 1_700_000_000_000
  const LIMIT = NOW + 168 * 60 * 60 * 1000 + 5 * 60 * 1000
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: LIMIT }) }, (home) =>
    assert.equal(keepwarmUntil(home, SID, NOW), LIMIT))
  withHome({ 'cache-tax_main.json': JSON.stringify({ [`deadline:${SID}`]: LIMIT + 1 }) }, (home) =>
    assert.equal(keepwarmUntil(home, SID, NOW), null))
  withHome({
    'cache-tax_a.json': JSON.stringify({ [`deadline:${SID}`]: NOW + 1000 }),
    'cache-tax_b.json': JSON.stringify({ [`deadline:${SID}`]: LIMIT + 9_999_999 }),
  }, (home) => assert.equal(keepwarmUntil(home, SID, NOW), NOW + 1000))
})
