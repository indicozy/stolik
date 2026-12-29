// The crash scenarios of the message path. The child is killed at one point, started again on the same folder, and
// the journal and the message store must show exact counts: one row per message, the hand-overs and sends that were
// really made, and the repeat line only where a hand-over may have been made twice.
import './helpers/isolate.ts'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { REPEAT_LINE } from '../src/router/deliver.ts'
import { prng } from './helpers/prng.ts'
import { runScenario, type Report, type Upd } from './crash/run.ts'

// The states a row may end in without a reason; any other state needs a reason.
const FINAL = ['handed', 'refused', 'expired', 'dropped', 'done', 'merged']
const MINUTE = 60_000
// The notice the owner gets when a message is too old to hand over.
const EXPIRED = 'more than 10 minutes old'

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

// A voice note is downloaded, then transcribed, then its row is committed. A kill in any of those steps leaves no
// hand-over behind, so the restart hands over the transcript once and no partial download is left in the folder.
for (const crashAt of ['prepare:download-mid', 'prepare:after-download', 'prepare:transcribe-mid'] as const) {
  test(`${crashAt} with a voice note: the transcript is handed over once, with no repeat and no .part file`, async () => {
    const r = await runScenario({ name: crashAt, updates: [{ voice: true }], crashAt })
    common(r, 1)
    assert.equal(r.handovers.length, 1, 'exactly one hand-over')
    assert.ok(r.handovers[0].includes('spoken words'), 'the hand-over carries the transcript')
    assert.ok(!r.handovers[0].includes(REPEAT_LINE), 'nothing was handed over before the kill, so there is no repeat')
    assert.deepEqual(r.partFiles, [], 'no .part file is left in the inbox')
  })
}

test('prepare:after-commit: the row is committed and not yet handed over, so the restart hands over once with no repeat', async () => {
  const r = await runScenario({ name: 'prepare:after-commit', updates: ['hello'], crashAt: 'prepare:after-commit' })
  common(r, 1)
  assert.equal(r.handovers.length, 1, 'exactly one hand-over')
  assert.ok(!r.handovers[0].includes(REPEAT_LINE), 'nothing was handed over before the kill, so there is no repeat')
})

test('command:after-effect: /close kills the session once in the whole journal, and the owner is told it closed and that the close may or may not have run', async () => {
  const r = await runScenario({ name: 'command:after-effect', updates: ['/close proj-replay'], crashAt: 'command:after-effect' })
  common(r, 1)
  assert.equal(r.killed.length, 1, 'exactly one close effect in the whole journal')
  assert.equal(r.sent.filter(t => t.includes('Closed on request')).length, 1, `the owner is told it closed once: ${JSON.stringify(r.sent)}`)
  assert.equal(r.sent.filter(t => t.includes('may or may not have run')).length, 1, `the owner is told the close may or may not have run once: ${JSON.stringify(r.sent)}`)
})

test('command:/close without a kill: the journal shows exactly one close effect, and the owner is told it closed', async () => {
  const r = await runScenario({ name: 'close', updates: ['/close proj-replay'], crashAt: undefined })
  assert.equal(r.killed.length, 1, 'exactly one close effect in the whole journal')
  assert.equal(r.sent.filter(t => t.includes('Closed on request')).length, 1, 'the owner is told once')
})

// "new proj-replay: hello" starts a session. A start killed after the spawn token has not started anything yet: the restart
// starts nothing by itself, hands nothing over, and the row waits for the owner. A start killed after the start may
// leave the session running or not; the restart never starts a second one.
for (const register of ['second', 'never'] as const) {
  test(`spawn:after-token, the session ${register === 'second' ? 'registers' : 'never registers'}: no start by itself, no hand-over, the owner is told once, and the row waits as start-failed`, async () => {
    const r = await runScenario({ name: 'spawn:after-token', updates: ['new proj-replay @claude: hello'], crashAt: 'spawn:after-token', startup: false, register })
    common(r, 1)
    assert.equal(r.started.length, 0, `no start by itself: ${JSON.stringify({ started: r.started, sent: r.sent, rows: r.rows })}`)
    assert.equal(r.handovers.length, 0, 'no hand-over')
    assert.equal(r.sent.filter(t => t.includes('did not connect')).length, 1, `the owner is told once: ${JSON.stringify(r.sent)}`)
    const waiting = r.rows.filter(row => row.state === 'waiting')
    assert.equal(waiting.length, 1, 'the row is waiting')
    assert.equal(waiting[0]?.reason, 'start-failed', 'the row waits as start-failed')
  })
}

for (const crashAt of ['spawn:after-start'] as const) {
  test(`${crashAt}: the session registers in the second start, so the hand-over is made once and never two starts`, async () => {
    const r = await runScenario({ name: crashAt, updates: ['new proj-replay @claude: hello'], crashAt, startup: false, register: 'second' })
    common(r, 1)
    assert.equal(r.started.length, 1, `never two starts: ${JSON.stringify({ started: r.started, sent: r.sent, rows: r.rows })}`)
    assert.equal(r.handovers.length, 1, 'exactly one hand-over')
    assert.ok(r.handovers[0].includes('hello'), 'the hand-over carries the text')
    assert.ok(!r.handovers[0].includes(REPEAT_LINE), 'nothing was handed over before the kill, so there is no repeat')
  })

  test(`${crashAt}: the session never registers, so there is no hand-over and the owner is told once`, async () => {
    const r = await runScenario({ name: crashAt, updates: ['new proj-replay @claude: hello'], crashAt, startup: false, register: 'never' })
    common(r, 1)
    assert.equal(r.started.length, 1, `never two starts: ${JSON.stringify({ started: r.started, sent: r.sent, rows: r.rows })}`)
    assert.equal(r.handovers.length, 0, 'no hand-over')
    assert.equal(r.sent.filter(t => t.includes('did not connect')).length, 1, `the owner is told once: ${JSON.stringify(r.sent)}`)
  })
}

// The same kill in mode "keep": the messages wait as rows, and the session that registers after the restart gets the first
// one once, and the others after it in the order sent.
test('spawn:after-start with inbox "keep": the session registers in the second start, the first message arrives once and the others after it in the order sent', async () => {
  const texts = ['new proj-replay @claude: hello', 'two', 'three']
  const r = await runScenario({ name: 'spawn:after-start keep', updates: texts, crashAt: 'spawn:after-start', startup: false, register: 'second', inbox: 'keep' })
  common(r, 3)
  assert.equal(r.started.length, 1, `never two starts: ${JSON.stringify({ started: r.started, sent: r.sent, rows: r.rows })}`)
  assert.equal(r.handovers.length, 3, `one hand-over per message: ${JSON.stringify({ handovers: r.handovers, sent: r.sent, rows: r.rows })}`)
  ;['hello', 'two', 'three'].forEach((t, i) => assert.ok(r.handovers[i].includes(t), `hand-over ${i + 1} is ${t}: ${JSON.stringify(r.handovers)}`))
  assert.ok(!r.handovers[0].includes(REPEAT_LINE), 'nothing was handed over before the kill, so there is no repeat')
  for (const row of r.rows) assert.equal(row.state, 'handed')
})

test('deliver:after-step with inbox "keep": the hand-over after the restart is made once and marked as a possible repeat', async () => {
  const r = await runScenario({ name: 'deliver:after-step keep', updates: ['hello'], crashAt: 'deliver:after-step', inbox: 'keep' })
  common(r, 1)
  assert.equal(r.handovers.length, 1)
  assert.ok(r.handovers[0].includes(REPEAT_LINE))
})

test('deliver:after-step:2: three messages are handed over in the order sent, and only the second carries the repeat line', async () => {
  const texts = ['one', 'two', 'three']
  const r = await runScenario({ name: 'deliver:after-step:2', updates: texts, crashAt: 'deliver:after-step:2' })
  common(r, 3)
  assert.equal(r.handovers.length, 3, 'one hand-over per message')
  texts.forEach((t, i) => assert.ok(r.handovers[i].includes(t), `hand-over ${i + 1} is ${t}`))
  assert.ok(!r.handovers[0].includes(REPEAT_LINE))
  assert.ok(r.handovers[1].includes(REPEAT_LINE), 'the second hand-over carries the repeat line')
  assert.ok(!r.handovers[2].includes(REPEAT_LINE))
})

test('prepare:after-commit, down 11 minutes: the message is too old, so there is no hand-over and the owner is told once', async () => {
  const r = await runScenario({ name: 'prepare:after-commit', updates: ['hello'], crashAt: 'prepare:after-commit', downFor: 11 * MINUTE })
  common(r, 1)
  assert.equal(r.handovers.length, 0, 'no hand-over')
  assert.equal(r.sent.filter(t => t.includes(EXPIRED)).length, 1, 'the owner is told once it is too old')
})

test('prepare:after-commit, down 11 minutes, the second start cannot send and the third start does: the owner is told once', async () => {
  const r = await runScenario({
    name: 'prepare:after-commit',
    updates: ['hello'],
    crashAt: 'prepare:after-commit',
    downFor: 11 * MINUTE,
    refuseSends: true,
    thirdStart: true,
  })
  common(r, 1)
  assert.equal(r.handovers.length, 0, 'no hand-over')
  assert.equal(r.sent.filter(t => t.includes(EXPIRED)).length, 1, 'the owner is told once, by the third start')
})

// Seeded runs: a random kill point of intake, prepare or deliver, reached on a random pass, over random text and voice
// messages. The kill may not be reached; then the run is a normal one. Runs are one after another, because each run
// ends every child it started.
const POINTS = [
  'intake:before-insert', 'intake:after-insert',
  'prepare:download-mid', 'prepare:after-download', 'prepare:transcribe-mid', 'prepare:after-commit',
  'deliver:after-step', 'deliver:after-send', 'deliver:after-handed',
] as const

// Seeds 11 to 20 hand the updates in as a burst, as the chat does. Four runs at a time; each run ends its own children.
describe('seeded runs', { concurrency: 4 }, () => {
for (let seed = 1; seed <= 20; seed++) {
  test(`seeded run ${seed}: one row per message, each handed over, a repeat only after a send, order kept`, async () => {
    const rand = prng(seed)
    const n = 3 + rand.int(4)
    const updates: Upd[] = Array.from({ length: n }, (_, i) => (rand.next() < 0.5 ? { voice: true } : `note ${i + 1}`))
    const point = rand.pick(POINTS)
    const crashAt = `${point}:${1 + rand.int(4)}` as const
    const why = `seed ${seed}, kill at ${crashAt}, ${n} messages`
    const r = await runScenario({ name: `seed ${seed}`, updates, crashAt, mayNotReach: true, burst: seed > 10 })
    const ids = Array.from({ length: n }, (_, i) => String(i + 1)) // the wire form of the chat ids
    assert.equal(r.rows.length, n, `one row per message (${why})`)
    assert.equal(r.confirmedUpTo, n, `every update was confirmed (${why})`)
    for (const row of r.rows) {
      assert.ok(FINAL.includes(row.state) || row.reason !== null, `row ${row.id} is ${row.state} with no reason (${why})`)
    }
    for (const id of ids) {
      assert.ok(r.handMsgs.includes(id), `message ${id} was handed over at least once (${why})`)
    }
    const count = new Map<string, number>()
    r.handMsgs.forEach((id, j) => {
      const c = (count.get(id) ?? 0) + 1
      count.set(id, c)
      if (c === 2) {
        assert.ok(point === 'deliver:after-send', `handed over twice only at deliver:after-send (${why})`)
        assert.ok(r.handovers[j].includes(REPEAT_LINE), `the second hand-over carries the repeat line (${why})`)
      }
      assert.ok(c <= 2, `at most two hand-overs of ${id} (${why})`)
    })
    const order = r.handMsgs.filter((id, j) => j === 0 || r.handMsgs[j - 1] !== id)
    assert.deepEqual(order, ids, `order kept, ignoring the repeat (${why})`)
  })
}
})
