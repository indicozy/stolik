// The state rules of the message inbox (brain/inbox.ts): every row of the allowed-changes table as a case, the refused
// events, the 10-minute rule, the rules at start, and property checks on 2,000 seeded random event lists. Pure: no I/O.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ASK_EXPIRE_MS, AUTO_DELIVER_MS, READ_ONLY_COMMANDS, atRestart, mayAutoDeliver, next } from '../src/brain/inbox.ts'
import type { InboxEvent, InboxState, InboxStep, InboxView, SessionRef, WaitReason } from '../src/brain/messages-types.ts'
import { prng, type Rand } from './helpers/prng.ts'

const MIN = 60_000
const T0 = 1_800_000_000_000
const FRESH = T0 + MIN
const SETTLED = new Set<InboxState>(['handed', 'refused', 'expired', 'dropped', 'done', 'merged'])
const OPEN_OR_SETTLED = new Set<InboxState>(['received', 'prepared', 'routed', 'handed', 'waiting', ...SETTLED])
const ALL_REASONS: WaitReason[] = [
  'starting', 'not-connected', 'needs-choice', 'held', 'quota', 'locked', 'rate-limit', 'transcription-failed',
  'download-failed', 'start-failed', 'backend-down', 'stale', 'interrupted',
]
const RESUMABLE: WaitReason[] = ['starting', 'not-connected', 'locked', 'rate-limit', 'quota', 'backend-down']
const target: SessionRef = { agent: 'claude', name: 'proj', cwd: '/work/proj', backendSessionId: null, spawnToken: null, key: null }
const other: SessionRef = { agent: 'claude', name: 'other', cwd: '/work/other', backendSessionId: null, spawnToken: null, key: null }
const SESSIONS = [target, other]

type Row = InboxView
const BODY = { body: 'hello', meta: {} }
function row(over: Partial<Row> = {}): Row {
  return { state: 'received', reason: null, step: null, receivedAt: T0, lateOk: false, askedAt: null, kind: 'message', prepared: null, target: null, ...over }
}
function waiting(reason: WaitReason, over: Partial<Row> = {}): Row {
  return row({ state: 'waiting', reason, prepared: BODY, target, ...over })
}

const PREPARED: InboxEvent = { t: 'prepared' }
const ROUTED: InboxEvent = { t: 'routed', target }
const HANDED: InboxEvent = { t: 'handed', repeat: false }
const RESUME: InboxEvent = { t: 'resume' }
const SEND_NOW: InboxEvent = { t: 'send-now' }
const DROP: InboxEvent = { t: 'drop' }
const EXPIRE: InboxEvent = { t: 'expire' }
const REFUSE: InboxEvent = { t: 'refuse', reason: 'file too large' }
const DONE: InboxEvent = { t: 'done', outcome: 'closed' }
const MERGE: InboxEvent = { t: 'merge', into: 1 }
const wait = (reason: WaitReason): InboxEvent => ({ t: 'wait', reason })
const restart = (now: number, gap: boolean): InboxEvent => ({ t: 'restart', now, gap })

type Want = { state: InboxState; reason: WaitReason | null } | 'refused'
type Case = { name: string; row: Row; e: InboxEvent; want: Want; now?: number }
const to = (state: InboxState, reason: WaitReason | null = null): Want => ({ state, reason })
const c = (name: string, r: Row, e: InboxEvent, want: Want, now = FRESH): Case => ({ name, row: r, e, want, now })

const TABLE: Case[] = [
  // Allowed changes, in table order.
  c('received -> prepared', row(), PREPARED, to('prepared')),
  c('received -> merged (album joined)', row(), MERGE, to('merged')),
  c('waiting(download-failed) -> merged (album joined at start)', row({ state: 'waiting', reason: 'download-failed' }), MERGE, to('merged')),
  c('waiting(stale) of a press -> refused', row({ state: 'waiting', reason: 'stale', kind: 'press' }), MERGE, 'refused'),
  ...(['download-failed', 'transcription-failed', 'locked', 'rate-limit'] as const).map((r) =>
    c(`received -> waiting(${r})`, row(), wait(r), to('waiting', r))),
  ...(['locked', 'rate-limit'] as const).map((r) =>
    c(`prepared -> waiting(${r})`, row({ state: 'prepared' }), wait(r), to('waiting', r))),
  c('prepared -> routed', row({ state: 'prepared' }), ROUTED, to('routed')),
  c('prepared -> done', row({ state: 'prepared' }), DONE, to('done')),
  c('prepared -> refused', row({ state: 'prepared' }), REFUSE, to('refused')),
  c('prepared -> waiting(needs-choice)', row({ state: 'prepared' }), wait('needs-choice'), to('waiting', 'needs-choice')),
  c('routed -> handed', row({ state: 'routed', target }), HANDED, to('handed')),
  c('routed -> handed (repeat)', row({ state: 'routed', target }), { t: 'handed', repeat: true }, to('handed')),
  ...(['starting', 'not-connected', 'backend-down', 'quota', 'held'] as const).map((r) =>
    c(`routed -> waiting(${r})`, row({ state: 'routed' }), wait(r), to('waiting', r))),
  c('waiting(starting) -> waiting(start-failed)', waiting('starting'), wait('start-failed'), to('waiting', 'start-failed')),
  ...RESUMABLE.map((r) => c(`waiting(${r}) -> routed (reason ended)`, waiting(r), RESUME, to('routed'))),
  ...ALL_REASONS.map((r) => c(`waiting(${r}) -> routed (send now)`, waiting(r), SEND_NOW, to('routed'))),
  c('waiting(needs-choice) -> routed (choice made)', waiting('needs-choice'), ROUTED, to('routed')),
  ...ALL_REASONS.map((r) => c(`waiting(${r}) -> dropped`, waiting(r), DROP, to('dropped'))),
  ...ALL_REASONS.map((r) => c(`waiting(${r}) -> expired (24 h after asked)`, waiting(r, { askedAt: T0 + 10 * MIN }), EXPIRE,
    to('expired'), T0 + 10 * MIN + ASK_EXPIRE_MS)),
  ...(['received', 'prepared', 'routed'] as const).map((s) =>
    c(`${s} -> waiting(stale) at start (restart after a gap)`, row({ state: s }), restart(FRESH, true), to('waiting', 'stale'))),
  c('waiting(not-connected) -> waiting(stale) at start (restart after a gap)', waiting('not-connected'),
    restart(FRESH, true), to('waiting', 'stale')),
  c('routed older than 10 min -> waiting(stale) at start', row({ state: 'routed', target }), restart(T0 + 11 * MIN, false),
    to('waiting', 'stale'), T0 + 11 * MIN),
  c('routed with a command step -> waiting(interrupted) at start', row({ state: 'routed', step: 'command:/close', target }),
    restart(FRESH, false), to('waiting', 'interrupted')),

  // Open decisions: the choice that neither loses nor repeats a message.
  c('routed -> done (a command ran to its end)', row({ state: 'routed', step: 'command:/close', target }), DONE, to('done')),
  c('press routed -> done', row({ state: 'routed', kind: 'press', step: 'command:/close' }), DONE, to('done')),
  c('press waiting(interrupted) -> routed (run again)', waiting('interrupted', { kind: 'press' }), SEND_NOW, to('routed')),
  c('prepared older than 10 min -> routed waits as stale', row({ state: 'prepared' }), ROUTED, to('waiting', 'stale'), T0 + 11 * MIN),
  c('waiting(needs-choice) older than 10 min -> routed (owner choice)', waiting('needs-choice', { askedAt: T0 + 11 * MIN }),
    ROUTED, to('routed'), T0 + 12 * MIN),
  c('handed after 10 min with late_ok', row({ state: 'routed', target, lateOk: true }), HANDED, to('handed'), T0 + 11 * MIN),
  c('routed -> waiting(needs-choice) (the target is gone)', row({ state: 'routed', target }), wait('needs-choice'), to('waiting', 'needs-choice')),
  c('handed after 10 min without late_ok: a fact is never refused', row({ state: 'routed', target }), HANDED, to('handed'), T0 + 11 * MIN),
  c('retry of a failed transcription: prepared again', waiting('transcription-failed', { prepared: null, target: null }), SEND_NOW, to('received')),
  c('unlocked before it was routed: routed again', waiting('locked', { target: null }), RESUME, to('prepared')),

  // Refused: each is a change the table does not list.
  c('handed from prepared', row({ state: 'prepared' }), HANDED, 'refused'),
  c('handed from received', row(), HANDED, 'refused'),
  c('handed from waiting', waiting('not-connected'), HANDED, 'refused'),
  c('handed for a press row', row({ state: 'routed', kind: 'press', target }), HANDED, 'refused'),
  c('routed from routed', row({ state: 'routed', target }), ROUTED, 'refused'),
  c('routed from received', row(), ROUTED, 'refused'),
  c('routed from waiting(locked)', waiting('locked'), ROUTED, 'refused'),
  c('prepared from prepared', row({ state: 'prepared' }), PREPARED, 'refused'),
  c('prepared from routed', row({ state: 'routed', target }), PREPARED, 'refused'),
  c('wait(locked) from routed', row({ state: 'routed' }), wait('locked'), 'refused'),
  c('wait(start-failed) from routed', row({ state: 'routed' }), wait('start-failed'), 'refused'),
  c('wait(starting) from prepared', row({ state: 'prepared' }), wait('starting'), 'refused'),
  c('wait(stale) from routed', row({ state: 'routed' }), wait('stale'), 'refused'),
  c('wait(interrupted) from routed', row({ state: 'routed' }), wait('interrupted'), 'refused'),
  c('wait with the same reason', waiting('locked'), wait('locked'), 'refused'),
  c('wait from waiting(stale)', waiting('stale'), wait('not-connected'), 'refused'),
  c('wait from waiting(interrupted)', waiting('interrupted'), wait('locked'), 'refused'),
  c('wait from waiting(start-failed)', waiting('start-failed'), wait('locked'), 'refused'),
  c('resume from waiting(start-failed)', waiting('start-failed'), RESUME, 'refused'),
  c('resume from waiting(transcription-failed)', waiting('transcription-failed'), RESUME, 'refused'),
  c('resume from waiting(download-failed)', waiting('download-failed'), RESUME, 'refused'),
  c('resume from waiting(stale)', waiting('stale'), RESUME, 'refused'),
  c('resume from waiting(interrupted): a command must not run again by itself', waiting('interrupted'), RESUME, 'refused'),
  c('resume from waiting(held): the cost guard waits for a tap', waiting('held'), RESUME, 'refused'),
  c('resume from waiting(needs-choice)', waiting('needs-choice'), RESUME, 'refused'),
  c('resume older than 10 min without late_ok', waiting('not-connected', { askedAt: T0 + 10 * MIN }), RESUME, 'refused',
    T0 + 10 * MIN),
  c('drop from routed', row({ state: 'routed', target }), DROP, 'refused'),
  c('drop from prepared', row({ state: 'prepared' }), DROP, 'refused'),
  c('drop from received', row(), DROP, 'refused'),
  c('expire one millisecond before 24 h', waiting('stale', { askedAt: T0 }), EXPIRE, 'refused', T0 + ASK_EXPIRE_MS - 1),
  c('expire without askedAt', waiting('stale'), EXPIRE, 'refused', T0 + 2 * ASK_EXPIRE_MS),
  c('expire from routed', row({ state: 'routed', askedAt: T0 }), EXPIRE, 'refused', T0 + 2 * ASK_EXPIRE_MS),
  c('refuse from routed', row({ state: 'routed', target }), REFUSE, 'refused'),
  c('refuse from waiting', waiting('not-connected'), REFUSE, 'refused'),
  c('done from received', row(), DONE, 'refused'),
  c('done from waiting', waiting('not-connected'), DONE, 'refused'),
  c('merge from prepared', row({ state: 'prepared' }), MERGE, 'refused'),
  c('merge from routed', row({ state: 'routed', target }), MERGE, 'refused'),
  c('merge of a press row', row({ kind: 'press' }), MERGE, 'refused'),
  c('send now from received', row(), SEND_NOW, 'refused'),
  c('send now from handed', row({ state: 'handed', target }), SEND_NOW, 'refused'),
]

for (const k of TABLE) {
  test(`${k.name}`, () => {
    const got: InboxStep = next(k.row, k.e, k.now ?? FRESH)
    if (k.want === 'refused') {
      assert.equal(got.ok, false, JSON.stringify(got))
      assert.ok(!got.ok && got.why.length > 0)
    } else {
      assert.deepEqual(got, { ok: true, state: k.want.state, reason: k.want.reason, settled: SETTLED.has(k.want.state) })
    }
  })
}

test('a settled row never changes, whatever the event', () => {
  const events: InboxEvent[] = [PREPARED, ROUTED, HANDED, wait('locked'), RESUME, SEND_NOW, DROP, REFUSE, DONE, MERGE,
    EXPIRE, restart(FRESH, true)]
  for (const s of SETTLED) {
    for (const e of events) {
      const got = next(row({ state: s, reason: null, askedAt: T0, target }), e, T0 + 2 * ASK_EXPIRE_MS)
      assert.equal(got.ok, false, `${s} with ${e.t}`)
    }
  }
})

test('events outside the union are refused and never throw', () => {
  const junk: unknown[] = [null, undefined, { t: 'bogus' }, 7, 'handed', { t: 'wait', reason: 'nope' }, { t: 'routed' }]
  for (const s of ['received', 'prepared', 'routed', 'waiting'] as const) {
    for (const e of junk) {
      let got: InboxStep | undefined
      assert.doesNotThrow(() => { got = next(row({ state: s, reason: s === 'waiting' ? 'locked' : null }), e as InboxEvent, FRESH) })
      assert.equal(got?.ok, false, `${s} with ${JSON.stringify(e)}`)
    }
  }
})

test('the 10-minute rule: mayAutoDeliver', () => {
  assert.equal(AUTO_DELIVER_MS, 10 * MIN)
  assert.equal(ASK_EXPIRE_MS, 24 * 60 * MIN)
  assert.equal(mayAutoDeliver(row(), T0), true)
  assert.equal(mayAutoDeliver(row(), T0 + AUTO_DELIVER_MS - 1), true)
  assert.equal(mayAutoDeliver(row(), T0 + AUTO_DELIVER_MS), false)
  assert.equal(mayAutoDeliver(row(), T0 + 3 * AUTO_DELIVER_MS), false)
  assert.equal(mayAutoDeliver(row({ lateOk: true }), T0 + 3 * AUTO_DELIVER_MS), true)
  assert.equal(mayAutoDeliver(row({ askedAt: T0 }), T0 + MIN), false)
})

test('expire needs 24 hours from the ask, counted to the millisecond', () => {
  const r = waiting('stale', { askedAt: T0 })
  assert.equal(next(r, EXPIRE, T0 + ASK_EXPIRE_MS - 1).ok, false)
  assert.deepEqual(next(r, EXPIRE, T0 + ASK_EXPIRE_MS), { ok: true, state: 'expired', reason: null, settled: true })
})

test('the read-only commands that may run again at start', () => {
  assert.deepEqual([...READ_ONLY_COMMANDS].sort(), ['/help', '/list', '/profiles', '/usage'])
})

test('at start: the step table of the commands run once', () => {
  const r = (over: Partial<InboxView>) => row({ state: 'routed', ...over })
  const cases: [string, Parameters<typeof atRestart>[0], number, boolean, string][] = [
    ['deliver, fresh: sent again with the repeat line', r({ step: 'deliver' }), FRESH, false, 'redeliver-labelled'],
    ['deliver after a gap: stale', r({ step: 'deliver' }), FRESH, true, 'stale'],
    ['deliver older than 10 min: stale', r({ step: 'deliver' }), T0 + 11 * MIN, false, 'stale'],
    ['spawn, fresh: waits for the token', r({ step: 'spawn' }), FRESH, false, 'await-spawn'],
    ['read-only command, fresh: runs again', r({ step: 'command:/list' }), FRESH, false, 'replay'],
    ['read-only command after a gap: stale', r({ step: 'command:/list' }), FRESH, true, 'stale'],
    ['command that changes things: interrupted', r({ step: 'command:/close' }), FRESH, false, 'interrupted'],
    ['command older than 10 min: still interrupted, not stale', r({ step: 'command:/close' }), T0 + 11 * MIN, false, 'interrupted'],
    ['prefix that writes: interrupted', r({ state: 'prepared', step: 'prefix:note' }), FRESH, false, 'interrupted'],
    ['addon callback: interrupted', r({ step: 'addon:callback' }), FRESH, false, 'interrupted'],
    ['press row with a deliver step: interrupted (never handed)', r({ kind: 'press', step: 'deliver' }), FRESH, false, 'interrupted'],
    ['unknown step: interrupted', r({ step: 'mystery' }), FRESH, false, 'interrupted'],
    ['waiting, no step, fresh: keeps its reason', r({ state: 'waiting' }), FRESH, false, 'keep-waiting'],
    ['waiting, no step, older than 10 min: stale', r({ state: 'waiting' }), T0 + 11 * MIN, false, 'stale'],
    ['waiting, no step, after a gap: stale', r({ state: 'waiting' }), FRESH, true, 'stale'],
    ['routed, no step, fresh: replay', r({}), FRESH, false, 'replay'],
    ['failed transcription after a gap: keeps Retry / Drop', r({ state: 'waiting', reason: 'transcription-failed' }), T0 + 11 * MIN, true, 'keep-waiting'],
    ['a choice, older than 10 min: keeps its buttons', r({ state: 'waiting', reason: 'needs-choice' }), T0 + 11 * MIN, false, 'keep-waiting'],
    ['interrupted, second restart: keeps Run again', r({ state: 'waiting', reason: 'interrupted', step: 'command:/close' }), T0 + 11 * MIN, false, 'keep-waiting'],
    ['sent on by the owner, old, waiting: still waits', r({ state: 'waiting', reason: 'not-connected', lateOk: true }), T0 + 60 * MIN, false, 'keep-waiting'],
    ['sent on by the owner, old, after a gap: asked again', r({ state: 'waiting', reason: 'not-connected', lateOk: true }), T0 + 60 * MIN, true, 'stale'],
  ]
  for (const [name, row, now, gap, want] of cases) {
    assert.equal(atRestart(row, now, gap), want, name)
  }
  for (const name of READ_ONLY_COMMANDS) {
    assert.equal(atRestart(r({ step: `command:${name}` }), FRESH, false), 'replay', name)
  }
})

// ---------- property checks ----------

type Step = { dt: number; e: unknown; bad: boolean }
type Run = { kind: 'message' | 'edit' | 'press'; steps: Step[] }
const DELTAS = [0, 1_000, MIN, 4 * MIN, 6 * MIN, 11 * MIN, 3 * 60 * MIN, 25 * 60 * MIN]
const JUNK: unknown[] = [null, undefined, { t: 'bogus' }, 7, { t: 'wait', reason: 'nope' }]

function genEvent(rand: Rand): unknown {
  switch (rand.int(13)) {
    case 0: return { t: 'prepared' }
    case 1: return { t: 'routed', target: rand.pick(SESSIONS) }
    case 2: return { t: 'handed', repeat: rand.int(2) === 1 }
    case 3: return { t: 'wait', reason: rand.pick(ALL_REASONS) }
    case 4: return { t: 'resume' }
    case 5: return { t: 'send-now' }
    case 6: return { t: 'drop' }
    case 7: return { t: 'refuse', reason: 'refused' }
    case 8: return { t: 'done', outcome: 'ok' }
    case 9: return { t: 'merge', into: 1 + rand.int(5) }
    case 10: return { t: 'expire' }
    case 11: return { t: 'restart', gap: rand.int(5) === 0 }
    default: return rand.pick(JUNK)
  }
}

function genRun(rand: Rand): Run {
  const kind = rand.pick(['message', 'message', 'edit', 'press'] as const)
  const steps: Step[] = []
  for (let i = 0; i < 40; i++) {
    const e = genEvent(rand)
    steps.push({ dt: rand.pick(DELTAS), e, bad: !isKnown(e) })
  }
  return { kind, steps }
}

function isKnown(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const t = (e as { t?: unknown }).t
  if (t === 'wait') return ALL_REASONS.includes((e as { reason: WaitReason }).reason)
  return ['prepared', 'routed', 'handed', 'resume', 'send-now', 'drop', 'refuse', 'done', 'merge', 'expire', 'restart'].includes(t as string)
}

// Replays a run on one row and returns the first broken check, or null. `reached` collects the states the run got to.
function replay(run: Run, reached?: Set<string>): string | null {
  const v: Row = row({ kind: run.kind })
  let now = T0
  let handedFresh = 0
  for (let i = 0; i < run.steps.length; i++) {
    const s = run.steps[i] as Step
    now += s.dt
    const e = s.e as { t?: string }
    const ev = (e && e.t === 'restart' ? { ...e, now } : e) as InboxEvent
    const before = { ...v }
    let got: InboxStep
    try {
      got = next(v, ev, now)
    } catch (err) {
      return `#${i} threw: ${String(err)}`
    }
    if (!got.ok) {
      if (typeof got.why !== 'string' || got.why.length === 0) return `#${i} refused without a reason`
      continue
    }
    if (s.bad) return `#${i} accepted an event outside the union`
    if (SETTLED.has(before.state)) return `#${i} changed a settled row (${before.state})`
    if (got.settled !== SETTLED.has(got.state)) return `#${i} settled flag disagrees with ${got.state}`
    reached?.add(got.state)
    if (ev.t === 'handed') {
      if (!ev.repeat) handedFresh++
      if (handedFresh > 1) return `#${i} handed twice without a repeat`
    }
    const chosen = ev.t === 'send-now' || (ev.t === 'routed' && before.state === 'waiting')
    if (got.state === 'routed' && before.state !== 'routed' && !chosen && now - v.receivedAt >= AUTO_DELIVER_MS && !v.lateOk) {
      return `#${i} moved a row older than 10 minutes on without late_ok`
    }
    if (got.state === 'routed' && before.state === 'waiting' && v.prepared === null && ev.t !== 'routed') return `#${i} routed a row with nothing to send`
    if (ev.t === 'prepared') v.prepared = BODY
    if (ev.t === 'routed' && got.state === 'routed') v.target = ev.target
    // The caller sets late_ok on a send-now and on an owner's choice; a stale row is asked, once.
    if (ev.t === 'send-now' || (ev.t === 'routed' && before.state === 'waiting')) v.lateOk = true
    v.state = got.state
    v.reason = got.reason
    if (got.state === 'waiting' && v.askedAt === null && now - v.receivedAt >= AUTO_DELIVER_MS) v.askedAt = now
    if ((v.state === 'waiting') !== (v.reason !== null)) return `#${i} reason and state disagree (${v.state}, ${v.reason})`
    if (!OPEN_OR_SETTLED.has(v.state)) return `#${i} unknown state ${v.state}`
  }
  return null
}

function shrink(run: Run): Run {
  const fails = (steps: Step[]): boolean => replay({ kind: run.kind, steps }) !== null
  let steps = run.steps
  for (let k = 1; k <= steps.length; k++) {
    if (fails(steps.slice(0, k))) { steps = steps.slice(0, k); break }
  }
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < steps.length; i++) {
      const cand = steps.filter((_, j) => j !== i)
      if (fails(cand)) { steps = cand; changed = true; break }
    }
  }
  return { kind: run.kind, steps }
}

function describe(run: Run): string {
  return run.steps.map((s, i) => `  ${i}: +${s.dt}ms ${String(JSON.stringify(s.e) ?? s.e)}`).join('\n')
}

test('2,000 random event lists of 40 events keep every check', () => {
  const reached = new Set<string>()
  for (let seed = 1; seed <= 2000; seed++) {
    const run = genRun(prng(seed))
    const why = replay(run, reached)
    if (why !== null) {
      const min = shrink(run)
      assert.fail(`seed ${seed}: ${replay(min)}\nshortest failing list (kind ${min.kind}):\n${describe(min)}`)
    }
  }
  for (const s of [...SETTLED, 'handed', 'waiting', 'routed']) {
    assert.ok(reached.has(s), `the generator never reached ${s}`)
  }
})
