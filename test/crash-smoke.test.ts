// The mechanism of the crash harness: a child is killed at a named point, restarted, and the journal and the message
// store show one row per message. The five scenarios are in test/crash-inbox.test.ts.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ISOLATED_ROOT } from './helpers/isolate.ts'
import { launchChild, runScenario } from './crash/run.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

test('death after the insert: one row after the restart, and the update is given again', async () => {
  const r = await runScenario({ name: 'intake:after-insert', updates: ['hello'], crashAt: 'intake:after-insert' })
  assert.equal(r.signal, 'SIGKILL')
  assert.equal(r.rows.length, 1, 'one row for one message')
  assert.deepEqual(r.given, [1, 1], 'the first start never confirmed the update, so it is given again')
  assert.equal(r.confirmedUpTo, 1)
})

test('death before the insert: the update is given again and ends as one row', async () => {
  const r = await runScenario({ name: 'intake:before-insert', updates: ['hello'], crashAt: 'intake:before-insert' })
  assert.equal(r.signal, 'SIGKILL')
  assert.equal(r.rows.length, 1)
  assert.deepEqual(r.given, [1, 1])
})

test('the n-th pass is the one that kills: the confirmed update stays, the next one is given again', async () => {
  const r = await runScenario({ name: 'intake:after-insert:2', updates: ['first', 'second'], crashAt: 'intake:after-insert:2' })
  assert.equal(r.signal, 'SIGKILL')
  assert.equal(r.rows.length, 2)
  assert.deepEqual(r.given, [1, 2, 2])
  assert.equal(r.confirmedUpTo, 2)
})

test('a state folder outside the temp folder: the child refuses, and nothing is created', async () => {
  const outside = [join(dirname(ISOLATED_ROOT), `crash-outside-${process.pid}`), `${ISOLATED_ROOT}-sibling`]
  for (const dir of outside) {
    const r = await launchChild(dir, [{ id: 1, text: 'hello' }])
    assert.equal(r.code, 2, 'the child exits with an error')
    assert.equal(r.signal, null)
    assert.match(r.stderr, /refused/)
    assert.equal(existsSync(dir), false, 'nothing was created outside the temp folder')
  }
})

test('crashPoint does nothing without both variables', () => {
  const file = pathToFileURL(join(HERE, '../src/router/crashpoint.ts')).href
  const code = `const m = await import(${JSON.stringify(file)}); m.crashPoint('intake:after-insert'); console.log('alive')`
  const cases: Record<string, string>[] = [
    { STOLIK_CRASH_AT: 'intake:after-insert' },
    { STOLIK_CRASH_TEST: '1' },
    {},
  ]
  for (const extra of cases) {
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], {
      env: { PATH: process.env.PATH ?? '', ...extra },
      encoding: 'utf8',
    })
    assert.equal(r.signal, null, `not killed with ${JSON.stringify(extra)}`)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /alive/)
  }
})
