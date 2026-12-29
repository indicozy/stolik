// The crash scenarios of the durable buttons (config buttons "durable"): the child is killed with SIGKILL right after a tap
// claimed its button, and started again on the same folder. Nothing is lost and nothing runs twice.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runScenario } from './crash/run.ts'

const show = (r: object): string => JSON.stringify(r)

test('press:after-claim on the pick of a session: nothing is handed over by itself; Do it again hands the message to the picked session, once', async () => {
  const r = await runScenario({
    name: 'pick', updates: ['hello there', { tap: 'proj-other' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', second: true,
    tapsAfter: ['Do it again'],
  })
  assert.equal(r.signal, 'SIGKILL', 'the first start was killed')
  assert.equal(r.sent.filter(t => /^Your tap on .* was interrupted\./.test(t)).length, 1, `told once: ${show(r.sent)}`)
  assert.equal(r.handovers.length, 1, `one hand-over in all: ${show({ handovers: r.handovers, sent: r.sent, rows: r.rows })}`)
  assert.ok(r.handovers[0].includes('hello there'))
  assert.equal(r.started.length, 0)
  assert.equal(r.rows.find(x => x.id === 1)?.state, 'handed', show(r.rows))
})

test('press:after-claim on the pick of a session, and no tap after it: no hand-over, and the message still waits for its owner', async () => {
  const r = await runScenario({
    name: 'pick, left', updates: ['hello there', { tap: 'proj-other' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', second: true,
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.equal(r.handovers.length, 0, show(r.handovers))
  const msg = r.rows.find(x => x.id === 1)
  assert.ok(msg && msg.state === 'waiting' && msg.reason !== null, `the message is not lost: ${show(r.rows)}`)
})

test('press:after-claim on the start of a session from the keyboard: nothing starts by itself; Do it again starts one session, which gets the message once', async () => {
  const r = await runScenario({
    name: 'start', updates: ['hello there', { tap: 'New' }, { tap: '^rt:[fr]:' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', second: true,
    register: 'restart', tapsAfter: ['Do it again'],
  })
  assert.equal(r.signal, 'SIGKILL', 'the first start was killed')
  assert.equal(r.sent.filter(t => /^Your tap on .* was interrupted\./.test(t)).length, 1, `told once: ${show(r.sent)}`)
  assert.equal(r.started.length, 1, `one start in all: ${show({ started: r.started, sent: r.sent, rows: r.rows })}`)
  assert.equal(r.handovers.length, 1, `the started session gets the message once: ${show({ handovers: r.handovers, sent: r.sent, rows: r.rows })}`)
})

test('press:after-claim on the start of a session, and no tap after it: nothing starts and the message still waits for its owner', async () => {
  const r = await runScenario({
    name: 'start, left', updates: ['hello there', { tap: 'New' }, { tap: '^rt:[fr]:' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', second: true,
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.equal(r.started.length, 0, show(r.started))
  assert.equal(r.handovers.length, 0)
  const msg = r.rows.find(x => x.id === 1)
  assert.ok(msg && msg.state === 'waiting' && msg.reason !== null, `the message is not lost: ${show(r.rows)}`)
})

// The approval: the claim of Allow is written and the router is killed before the verdict leaves. Nothing answers the
// request while the session is away; when the same process registers again it gets that verdict, once.
test('press:after-claim on Allow of a permission prompt: the session that asked gets the verdict once, after it registered again', async () => {
  const r = await runScenario({
    name: 'allow', updates: [{ tap: '^perm:allow:' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', permission: 'abcde',
  })
  assert.equal(r.signal, 'SIGKILL', 'the first start was killed')
  assert.deepEqual(r.verdicts, ['allow abcde'], show({ verdicts: r.verdicts, sent: r.sent }))
})

test('press:after-claim on Allow, and the session never registers again: no verdict at all', async () => {
  const r = await runScenario({
    name: 'allow, gone', updates: [{ tap: '^perm:allow:' }], crashAt: 'press:after-claim', inbox: 'keep', buttons: 'durable', permission: 'abcde', startupAfter: false,
  })
  assert.equal(r.signal, 'SIGKILL')
  assert.deepEqual(r.verdicts, [], show({ verdicts: r.verdicts, sent: r.sent }))
})

test('Allow of a permission prompt without a kill: one verdict', async () => {
  const r = await runScenario({ name: 'allow, no kill', updates: [{ tap: '^perm:allow:' }], inbox: 'keep', buttons: 'durable', permission: 'abcde' })
  assert.deepEqual(r.verdicts, ['allow abcde'])
})
