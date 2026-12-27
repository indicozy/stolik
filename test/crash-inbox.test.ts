// The five crash scenarios of the message path. The child is killed at one point, started again on the same folder, and
// the journal and the message store must show exact counts: one row per message, the hand-overs and sends that were
// really made, and the repeat line only where a hand-over may have been made twice.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { REPEAT_LINE } from '../src/router/deliver.ts'
import { runScenario, type Report } from './crash/run.ts'

// The states a row may end in without a reason; any other state needs a reason.
const FINAL = ['handed', 'refused', 'expired', 'dropped', 'done', 'merged']

// Checks what every scenario must show: the child was killed, there is one row per message, and no row is left open
// without a reason.
function common(r: Report, texts: number): void {
  assert.equal(r.signal, 'SIGKILL', 'the first start was killed')
  assert.equal(r.rows.length, texts, 'one row per message')
  for (const row of r.rows) {
    assert.ok(FINAL.includes(row.state) || row.reason !== null, `row ${row.id} is ${row.state} with no reason`)
  }
  assert.equal(r.confirmedUpTo, texts, 'every update was confirmed in the end')
}

test('intake:after-insert: the message is stored and not yet handled, so it is given again and handed over once', async () => {
  const r = await runScenario({ name: 'intake:after-insert', updates: ['hello'], crashAt: 'intake:after-insert' })
  common(r, 1)
  assert.deepEqual(r.given, [1, 1])
  assert.equal(r.handovers.length, 1)
  assert.ok(!r.handovers[0].includes(REPEAT_LINE), 'nothing was handed over before the kill, so there is no repeat')
})

test('deliver:after-step: the step was begun and the restart marks the hand-over as a possible repeat', async () => {
  const r = await runScenario({ name: 'deliver:after-step', updates: ['hello'], crashAt: 'deliver:after-step' })
  common(r, 1)
  assert.deepEqual(r.given, [1])
  assert.equal(r.handovers.length, 1)
  assert.ok(r.handovers[0].includes(REPEAT_LINE), 'the hand-over after the restart carries the repeat line')
})

test('deliver:after-send: the hand-over was made, so the restart makes it again and marks it as a repeat', async () => {
  const r = await runScenario({ name: 'deliver:after-send', updates: ['hello'], crashAt: 'deliver:after-send' })
  common(r, 1)
  assert.deepEqual(r.given, [1])
  assert.equal(r.handovers.length, 2, 'exactly two hand-overs: the one before the kill and the one after')
  assert.ok(!r.handovers[0].includes(REPEAT_LINE))
  assert.ok(r.handovers[1].includes(REPEAT_LINE), 'the second hand-over carries the repeat line')
})

test('deliver:after-handed: the row was settled before the kill, so the restart does not hand over again', async () => {
  const r = await runScenario({ name: 'deliver:after-handed', updates: ['hello'], crashAt: 'deliver:after-handed' })
  common(r, 1)
  assert.deepEqual(r.given, [1])
  assert.equal(r.handovers.length, 1, 'exactly one hand-over')
  assert.ok(!r.handovers[0].includes(REPEAT_LINE))
})

test('command:after-step: /close is not run again on the restart, and the owner is told it may or may not have run', async () => {
  const r = await runScenario({ name: 'command:after-step', updates: ['/close proj-replay'], crashAt: 'command:after-step' })
  common(r, 1)
  assert.deepEqual(r.given, [1])
  assert.deepEqual(r.killed, [], 'no session is killed in the whole journal')
  const told = r.sent.filter(t => t.includes('may or may not have run'))
  assert.equal(told.length, 1, 'exactly one send says the command may or may not have run')
  assert.equal(r.rows[0].state, 'waiting')
  assert.equal(r.rows[0].reason, 'interrupted')
})
