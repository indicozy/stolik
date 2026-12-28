// cost-guard's handlers over a fake peer: the gate's hold and its notice, the three buttons (Send anyway, New session,
// Cancel), the release window, and the fail-open path when the notice cannot be sent. The transcript is a real file in a
// temporary home folder.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { makeGuard, type GuardHost } from '../src/addons/cost-guard/guard.ts'
import { newSessionPrompt } from '../src/addons/cost-guard/decide.ts'
import { transcriptPath } from '../src/addons/cost-guard/transcript.ts'
import { processComm } from '../src/adapters/platform/process.ts'
import { removeDir, tmpDir } from './helpers/addon-fakes.ts'

const MIN = 60_000
const NOW0 = Date.parse('2026-11-17T12:00:00.000Z')

// A host that records each request and answers from `answers` (a throw is a failed request).
class FakePeer implements GuardHost {
  readonly requests: Array<{ op: string; payload: Record<string, unknown> }> = []
  answers: Record<string, (payload: Record<string, unknown>) => unknown> = {}
  async request(op: string, payload: Record<string, unknown>): Promise<unknown> {
    this.requests.push({ op, payload })
    const f = this.answers[op]
    return f ? f(payload) : {}
  }
  ops(): string[] {
    return this.requests.map((r) => r.op)
  }
  last(op: string): Record<string, unknown> | undefined {
    return this.requests.filter((r) => r.op === op).at(-1)?.payload
  }
}

// A transcript of the session in the home folder: one assistant turn with `contextTokens` that ended `idleMin` minutes ago.
function writeSession(home: string, cwd: string, sid: string, idleMin: number, contextTokens = 154_000, nowMs = NOW0): void {
  const path = transcriptPath(home, cwd, sid) as string
  mkdirSync(dirname(path), { recursive: true })
  const at = new Date(nowMs - idleMin * MIN).toISOString()
  const entry = { type: 'assistant', timestamp: at, message: { usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: contextTokens } } }
  writeFileSync(path, JSON.stringify(entry) + '\n')
}

function setup(over: { idleMin?: number; contextTokens?: number; warmUntil?: number; startedAt?: number | null } = {}) {
  const home = tmpDir('cg-home')
  const cwd = '/home/u/proj'
  writeSession(home, cwd, 'sess-1', over.idleMin ?? 125, over.contextTokens ?? 154_000)
  const peer = new FakePeer()
  let now = NOW0
  let starts = 0
  const logs: string[] = []
  const guard = makeGuard({
    host: peer,
    now: () => now,
    home,
    warmUntil: () => over.warmUntil ?? null,
    startedAt: () => {
      starts++
      return over.startedAt ?? null
    },
    log: (m) => logs.push(m),
  })
  const session = { name: 'proj', cwd, backendSessionId: 'sess-1' }
  const gateReq = (messageId: string) => ({ session, messageId, kind: 'text', length: 5 })
  return {
    home,
    cwd,
    peer,
    guard,
    session,
    gateReq,
    logs,
    advance: (ms: number) => (now += ms),
    startReads: () => starts,
    cleanup: () => removeDir(home),
  }
}

// A sleeping process whose executable is named claude (a link to sleep), so its comm reads 'claude'. The caller stops it.
async function spawnClaude(dir: string): Promise<ChildProcess> {
  mkdirSync(dir, { recursive: true })
  const link = join(dir, 'claude')
  symlinkSync('/bin/sleep', link)
  const child = spawn(link, ['60'], { stdio: 'ignore' })
  for (let i = 0; i < 300 && processComm(child.pid as number) !== 'claude'; i++) await new Promise((r) => setTimeout(r, 10))
  return child
}

test('an expired cache holds the message at once, then the notice goes out with its three buttons and the week line', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({ refuse: false, usedPct: 58, pacePct: 36 })
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:50')), { hold: true })
    await s.guard.idle()
    assert.deepEqual(s.peer.ops(), ['quota', 'send'])
    const send = s.peer.last('send') as { text: string; replyTo: string; rows: Array<Array<{ text: string; data: string }>> }
    assert.equal(
      send.text,
      "⏸ Held: proj's cache expired (idle 2h 05m, context 154k). Sending now re-reads the whole history uncached, about 10-15x a normal turn.\n" +
        'Week: 58% used, pace 36%.',
    )
    assert.equal(send.replyTo, 'tg:50')
    assert.deepEqual(send.rows, [
      [
        { text: 'Send anyway', data: 'release:tg:50' },
        { text: 'New session', data: 'new:tg:50' },
      ],
      [{ text: 'Cancel', data: 'cancel:tg:50' }],
    ])
  } finally {
    s.cleanup()
  }
})

test('without a readable quota the notice has no week line', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => {
      throw new Error('quota not available')
    }
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:51')), { hold: true })
    await s.guard.idle()
    const text = (s.peer.last('send') as { text: string }).text
    assert.doesNotMatch(text, /Week:/)
    assert.match(text, /^⏸ Held: proj's cache expired \(idle 2h 05m, context 154k\)\./)
    assert.ok(s.logs.some((l) => /quota unavailable/.test(l)))
  } finally {
    s.cleanup()
  }
})

test('the gate passes an expired cache while the keep-warm window is open, and holds it again after the window', async () => {
  const warm = setup({ warmUntil: NOW0 + 30 * MIN, startedAt: NOW0 - 200 * MIN })
  try {
    assert.deepEqual(await warm.guard.gate(warm.gateReq('tg:70')), { hold: false })
    await warm.guard.idle()
    assert.equal(warm.peer.requests.length, 0, 'no notice for a message the window passed')
  } finally {
    warm.cleanup()
  }
  const ended = setup({ warmUntil: NOW0 - MIN, startedAt: NOW0 - 200 * MIN })
  try {
    assert.deepEqual(await ended.guard.gate(ended.gateReq('tg:71')), { hold: true })
  } finally {
    ended.cleanup()
  }
})

// The keep-warm line the mod leaves in the transcript, appended after the session's last assistant entry.
const keepwarmLine = (at: number, cold: boolean) => JSON.stringify({
  type: 'system',
  subtype: 'local_command',
  timestamp: new Date(at).toISOString(),
  content: `<local-command-stdout>cache-tax: keepwarm on for 8h00m. ${cold ? 'The cache is cold now, so the first ping comes 50m after the next turn.' : 'The next ping comes 50m after the last turn.'}</local-command-stdout>`,
}) + '\n'

test('a keep-warm switched on while the cache was cold holds the message; a warm switch-on passes; a turn after the cold one passes', async () => {
  // The last turn ended 125 minutes ago; the process started 200 minutes ago and the window is open.
  const cold = setup({ idleMin: 125, warmUntil: NOW0 + 30 * MIN, startedAt: NOW0 - 200 * MIN })
  try {
    appendFileSync(transcriptPath(cold.home, cold.cwd, 'sess-1') as string, keepwarmLine(NOW0 - 124 * MIN, true))
    assert.deepEqual(await cold.guard.gate(cold.gateReq('tg:90')), { hold: true }, 'the cold switch-on is not kept warm')
    await cold.guard.idle()
  } finally {
    cold.cleanup()
  }
  const warm = setup({ idleMin: 125, warmUntil: NOW0 + 30 * MIN, startedAt: NOW0 - 200 * MIN })
  try {
    appendFileSync(transcriptPath(warm.home, warm.cwd, 'sess-1') as string, keepwarmLine(NOW0 - 124 * MIN, false))
    assert.deepEqual(await warm.guard.gate(warm.gateReq('tg:91')), { hold: false }, 'a warm switch-on passes')
  } finally {
    warm.cleanup()
  }
  const turn = setup({ idleMin: 125, warmUntil: NOW0 + 30 * MIN, startedAt: NOW0 - 200 * MIN })
  try {
    const path = transcriptPath(turn.home, turn.cwd, 'sess-1') as string
    appendFileSync(path, keepwarmLine(NOW0 - 124 * MIN, true))
    // A new turn after the cold switch-on: its context is big and its cache idle 100 minutes, so the window passes it.
    const at = new Date(NOW0 - 100 * MIN).toISOString()
    appendFileSync(path, JSON.stringify({ type: 'assistant', timestamp: at, message: { usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 154_000 } } }) + '\n')
    assert.deepEqual(await turn.guard.gate(turn.gateReq('tg:92')), { hold: false }, 'a new turn clears the cold flag')
  } finally {
    turn.cleanup()
  }
})

test('an open window does not pass a resumed session: a process started after its last turn, or with no known start, is held', async () => {
  const resumed = setup({ warmUntil: NOW0 + 30 * MIN, startedAt: NOW0 - 10 * MIN })
  try {
    assert.deepEqual(await resumed.guard.gate(resumed.gateReq('tg:72')), { hold: true }, 'the cache is cold: started after the last turn')
    assert.equal(resumed.startReads(), 1, 'the start is read while the window is open')
    await resumed.guard.idle()
  } finally {
    resumed.cleanup()
  }
  const unknown = setup({ warmUntil: NOW0 + 30 * MIN, startedAt: null })
  try {
    assert.deepEqual(await unknown.guard.gate(unknown.gateReq('tg:73')), { hold: true }, 'an unknown start: no bypass')
    await unknown.guard.idle()
  } finally {
    unknown.cleanup()
  }
  const closed = setup({ startedAt: NOW0 - 200 * MIN })
  try {
    assert.deepEqual(await closed.guard.gate(closed.gateReq('tg:74')), { hold: true })
    assert.equal(closed.startReads(), 0, 'no window open: the start is not read')
    await closed.guard.idle()
  } finally {
    closed.cleanup()
  }
})

test('the real readers on a temp home: a process started before the last turn passes an open window, a resumed one is held', async () => {
  const home = tmpDir('cg-real')
  const cwd = '/home/u/real'
  const sid = '11111111-2222-3333-4444-555555555555'
  const now = Date.now()
  const peer = new FakePeer()
  // No injected readers: the analysis, the window and the start are read from `home`.
  const guard = makeGuard({ host: peer, now: () => now, home, log: () => {} })
  const session = { name: 'real', cwd, backendSessionId: sid }
  const claude = await spawnClaude(join(home, 'bin'))
  try {
    // One big turn that ended 125 minutes ago, and a cache-tax store with a window that ends in 30 minutes.
    writeSession(home, cwd, sid, 125, 154_000, now)
    const store = join(home, '.claude', 'plugins', 'store')
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, 'cache-tax_test.json'), JSON.stringify({ [`deadline:${sid}`]: now + 30 * MIN }))
    // The live session file: the process started 200 minutes ago, before the last turn.
    const sessions = join(home, '.claude', 'sessions')
    mkdirSync(sessions, { recursive: true })
    const file = join(sessions, `${claude.pid}.json`)
    writeFileSync(file, JSON.stringify({ pid: claude.pid, sessionId: sid, startedAt: now - 200 * MIN }))
    assert.deepEqual(await guard.gate({ session, messageId: 'tg:80', kind: 'text', length: 5 }), { hold: false })
    // Resumed: the same window, but the process started 10 minutes ago, after the last turn.
    writeFileSync(file, JSON.stringify({ pid: claude.pid, sessionId: sid, startedAt: now - 10 * MIN }))
    assert.deepEqual(await guard.gate({ session, messageId: 'tg:81', kind: 'text', length: 5 }), { hold: true })
    await guard.idle()
  } finally {
    claude.kill()
    removeDir(home)
  }
})

test('the gate passes a message when the cache is warm, the context is small, the session id is unknown, or no transcript exists', async () => {
  for (const over of [{ idleMin: 30 }, { contextTokens: 99_000 }] as const) {
    const s = setup(over)
    try {
      assert.deepEqual(await s.guard.gate(s.gateReq('tg:60')), { hold: false }, JSON.stringify(over))
      await s.guard.idle()
      assert.equal(s.peer.requests.length, 0, 'no notice for a passed message')
    } finally {
      s.cleanup()
    }
  }
  const s = setup()
  try {
    assert.deepEqual(await s.guard.gate({ ...s.gateReq('tg:61'), session: { ...s.session, backendSessionId: null } }), { hold: false })
    assert.deepEqual(await s.guard.gate({ ...s.gateReq('tg:62'), session: { ...s.session, backendSessionId: 'missing' } }), { hold: false })
    assert.deepEqual(await s.guard.gate({ messageId: 'tg:63' }), { hold: false }, 'a payload without a session passes')
  } finally {
    s.cleanup()
  }
})

test('Send anyway releases the message, and the same session then goes through for 10 minutes', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:70'))
    await s.guard.idle()
    s.peer.answers.release = () => ({ ok: true })
    assert.deepEqual(await s.guard.callback({ data: 'release:tg:70', messageId: 'tg:999' }), { toast: 'sent' })
    assert.deepEqual(s.peer.last('release'), { messageId: 'tg:70' })
    // A follow-up of the same session, inside the window, is not held.
    s.advance(2 * MIN)
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:71')), { hold: false })
    // After the window it is held again.
    s.advance(9 * MIN)
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:72')), { hold: true })
    await s.guard.idle()
  } finally {
    s.cleanup()
  }
})

test('a failed release says why, and does not open the window', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:80'))
    await s.guard.idle()
    s.peer.answers.release = () => ({ ok: false, error: 'the session is gone or not connected' })
    assert.deepEqual(await s.guard.callback({ data: 'release:tg:80', messageId: 'tg:999' }), {
      toast: 'Not sent: the session is gone or not connected',
    })
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:81')), { hold: true }, 'still held: the window was not opened')
    await s.guard.idle()
  } finally {
    s.cleanup()
  }
})

test('Cancel drops the held message and says so; a refused drop is said too', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:90'))
    await s.guard.idle()
    s.peer.answers.drop = () => ({ ok: true })
    assert.deepEqual(await s.guard.callback({ data: 'cancel:tg:90', messageId: 'tg:999' }), { toast: 'cancelled' })
    assert.deepEqual(s.peer.last('drop'), { messageId: 'tg:90' })
    s.peer.answers.drop = () => ({ ok: false, error: 'no message of yours is held with that id' })
    assert.deepEqual(await s.guard.callback({ data: 'cancel:tg:90', messageId: 'tg:999' }), {
      toast: 'Not cancelled: no message of yours is held with that id',
    })
  } finally {
    s.cleanup()
  }
})

test('New session starts a session in the held folder with the owner message, then drops the held one', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:100'))
    await s.guard.idle()
    s.peer.answers.held = () => ({ ok: true, text: 'carry on with the parser', session: { name: 'proj', cwd: s.cwd, backendSessionId: 'sess-1' } })
    s.peer.answers.spawn = () => ({ ok: true })
    s.peer.answers.drop = () => ({ ok: true })
    assert.deepEqual(await s.guard.callback({ data: 'new:tg:100', messageId: 'tg:999' }), { toast: 'Starting a new session…' })
    await s.guard.idle()
    const spawn = s.peer.last('spawn') as { dir: string; prompt: string; messageId: string }
    assert.equal(spawn.dir, s.cwd)
    assert.equal(spawn.messageId, 'tg:100')
    const path = transcriptPath(s.home, s.cwd, 'sess-1') as string
    assert.equal(spawn.prompt, newSessionPrompt(path, 'carry on with the parser'))
    assert.ok(s.peer.ops().indexOf('spawn') < s.peer.ops().lastIndexOf('drop'), 'the held message is dropped after the spawn')
    assert.deepEqual(s.peer.last('drop'), { messageId: 'tg:100' })
    assert.equal((s.peer.last('send') as { text: string }).text, 'New session started in proj.')
  } finally {
    s.cleanup()
  }
})

test('a failed new session keeps the message held and says why in General', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:110'))
    await s.guard.idle()
    s.peer.answers.held = () => ({ ok: true, text: 'x', session: { name: 'proj', cwd: s.cwd, backendSessionId: 'sess-1' } })
    s.peer.answers.spawn = () => ({ ok: false, error: 'that folder is not trusted yet' })
    await s.guard.callback({ data: 'new:tg:110', messageId: 'tg:999' })
    await s.guard.idle()
    assert.equal(s.peer.ops().includes('drop'), false, 'not dropped')
    assert.equal(
      (s.peer.last('send') as { text: string }).text,
      'Could not start a new session: that folder is not trusted yet. The message is still held.',
    )
  } finally {
    s.cleanup()
  }
})

test('a button for a message that is no longer held says so, and an unknown button is not available', async () => {
  const s = setup()
  try {
    s.peer.answers.held = () => ({ ok: false, error: 'no message of yours is held with that id' })
    s.peer.answers.drop = () => ({ ok: false, error: 'no message of yours is held with that id' })
    assert.deepEqual(await s.guard.callback({ data: 'cancel:tg:5', messageId: 'tg:1' }), {
      toast: 'Not cancelled: no message of yours is held with that id',
    })
    assert.deepEqual(await s.guard.callback({ data: 'bogus', messageId: 'tg:1' }), { toast: 'Not available.' })
    await s.guard.callback({ data: 'new:tg:5', messageId: 'tg:1' })
    await s.guard.idle()
    assert.equal((s.peer.last('send') as { text: string }).text, 'Could not start a new session: no message of yours is held with that id.')
  } finally {
    s.cleanup()
  }
})

test('when the notice cannot be sent, the message is released (the guard fails open)', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    s.peer.answers.send = () => {
      throw new Error('telegram is down')
    }
    s.peer.answers.release = () => ({ ok: true })
    assert.deepEqual(await s.guard.gate(s.gateReq('tg:120')), { hold: true })
    await s.guard.idle()
    assert.deepEqual(s.peer.last('release'), { messageId: 'tg:120' })
    assert.ok(s.logs.some((l) => /the notice failed, releasing the message: telegram is down/.test(l)))
  } finally {
    s.cleanup()
  }
})

test('a request that fails outright during a new session is said in General, and the message stays held', async () => {
  const s = setup()
  try {
    s.peer.answers.quota = () => ({})
    await s.guard.gate(s.gateReq('tg:130'))
    await s.guard.idle()
    s.peer.answers.held = () => {
      throw new Error('access denied')
    }
    await s.guard.callback({ data: 'new:tg:130', messageId: 'tg:999' })
    await s.guard.idle()
    assert.equal(
      (s.peer.last('send') as { text: string }).text,
      'Could not start a new session: access denied. The message is still held.',
    )
    assert.equal(s.peer.ops().includes('drop'), false)
  } finally {
    s.cleanup()
  }
})
