// The crash harness, smoke level: a real SIGKILL at a named point, a restart on the same folder, and the checks on what
// is left. Each child is a separate process; the parent keeps the fake chat and the fake agent.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ISOLATED_ROOT } from './helpers/isolate.ts'
import { launchChild, runScenario } from './crash/run.ts'
import { World } from './crash/world.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

test('death after the insert: one row after the restart, and the update is given again', async () => {
  const r = await runScenario({
    name: 'intake:after-insert',
    script: [{ t: 'update', key: 'u1', text: 'hello' }],
    crashAt: 'intake:after-insert',
    expect: {},
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.deepEqual(r.rows.map(row => row.key), ['u1'])
  assert.deepEqual(r.given, ['u1', 'u1'], 'the first run never confirmed u1, so it is given again')
  assert.deepEqual(r.confirmedUpTo, 1)
})

test('death before the insert: the update is given again and ends as one row', async () => {
  const r = await runScenario({
    name: 'intake:before-insert',
    script: [{ t: 'update', key: 'u1', text: 'hello' }],
    crashAt: 'intake:before-insert',
    expect: {},
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.deepEqual(r.rows.map(row => row.key), ['u1'])
  assert.deepEqual(r.given, ['u1', 'u1'])
})

test('the n-th pass is the one that kills: the confirmed update stays, the next one is given again', async () => {
  const r = await runScenario({
    name: 'intake:after-insert:2',
    script: [
      { t: 'update', key: 'u1', text: 'first' },
      { t: 'update', key: 'u2', text: 'second' },
    ],
    crashAt: 'intake:after-insert:2',
    expect: {},
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.deepEqual(r.rows.map(row => row.key), ['u1', 'u2'])
  assert.deepEqual(r.given, ['u1', 'u2', 'u2'])
  assert.equal(r.confirmedUpTo, 2)
})

test('a state folder outside the temp folder: the child refuses, and nothing is created', async () => {
  const outside = [join(dirname(ISOLATED_ROOT), `crash-outside-${process.pid}`), `${ISOLATED_ROOT}-sibling`]
  for (const dir of outside) {
    const r = await launchChild(dir, new World())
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
