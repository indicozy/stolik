// Delivery logs: one trace per inbound message, one final inbound_outcome per message (structured log and audit), the
// start-of-session lines, and the socket gate's drops in the router's log. The script reads the log back.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { INBOUND_RATE_LIMIT } from '../src/router/state.ts'
import { readEntries, routerLogPath, type LogEntry } from '../src/router/log.ts'
import { gateDropOf } from '../src/adapters/channel/server.ts'
import type { GateDrop } from '../src/ports.ts'
import { logSocketDrop, openInbound } from '../src/router/outcome.ts'
import { spawnFor } from '../src/router/spawn.ts'
import { newTraceId, runTraced } from '../src/brain/observe.ts'
import type { Inbound } from '../src/brain/chat-types.ts'
import { ISOLATED_ROOT } from './helpers/isolate.ts'

const PROJ = `${HOME}/proj`
const SCRIPT = join(dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'undelivered.mjs')

// The structured-log lines of one message (matched by its chat message id).
function linesOf(id: string): LogEntry[] {
  return readEntries([routerLogPath()]).filter((e) => e.fields.message_id === id)
}

// The final and queued outcome lines of one message, in order.
function outcomesOf(id: string): Array<{ outcome: unknown; reason?: unknown; session?: unknown; trace?: string }> {
  return linesOf(id)
    .filter((e) => e.msg === 'inbound_outcome')
    .map((e) => ({ outcome: e.fields.outcome, reason: e.fields.reason, session: e.fields.session, trace: e.trace }))
}

function finals(id: string): Array<{ outcome: unknown; reason?: unknown; session?: unknown; trace?: string }> {
  return outcomesOf(id).filter((o) => o.outcome !== 'queued')
}

// A router over the fakes with a connected session on PROJ (so a message in the DM routes to it).
async function withSession() {
  const h = harness({ inboxDir: join(ISOLATED_ROOT, 'inbox') })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
  await flush()
  return { ...h, conn }
}

// Starts with no session: a message that names the project starts one (the start is the fake's).
async function withoutSession() {
  const h = harness({ startWhenNoSession: true, inboxDir: join(ISOLATED_ROOT, 'inbox') })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  h.agent.trusted.add(PROJ)
  return h
}

// A message that starts a session in PROJ (the start path itself: routing a name to a start is not what it tests).
async function start(h: ReturnType<typeof harness>, m: Inbound): Promise<void> {
  openInbound(m)
  await spawnFor(h.router, 'proj', PROJ, m, m.text)
}

// A download that succeeds without touching the disk (the router's inbox is a fake path in these tests).
function fakeDownloads(chat: { download: (ref: string, dest: string, maxBytes: number) => Promise<void> }): void {
  chat.download = async () => {}
}

test('a delivered text has one final outcome, delivered, and it names the session', async () => {
  const h = await withSession()
  await h.chat.inbound(textFrom('hello there', { messageId: tgMsg(9001) }))
  await flush()
  const f = finals(tgMsg(9001))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'delivered')
  assert.equal(f[0].session, 'proj')
})

test('a voice note has one final outcome, and every line about it carries the same trace', async () => {
  const h = await withSession()
  fakeDownloads(h.router.chat)
  await h.chat.inbound(textFrom('', { messageId: tgMsg(9002), kind: 'voice', fileRef: 'v1', fileName: 'v.ogg' }))
  await flush()
  const lines = linesOf(tgMsg(9002))
  assert.equal(finals(tgMsg(9002)).length, 1)
  assert.ok(lines.length >= 2, 'the arrival and the outcome are both logged')
  const traces = new Set(lines.map((e) => e.trace))
  assert.equal(traces.size, 1, `one trace for the note, got ${[...traces].join(',')}`)
  assert.ok(lines.every((e) => e.trace !== undefined))
})

test('an album of 3 has one final outcome', async () => {
  const h = await withSession()
  fakeDownloads(h.router.chat)
  const album = [1, 2, 3].map((i) => ({ messageId: tgMsg(9010 + i), kind: 'photo' as const, fileRef: `p${i}`, fileName: `p${i}.jpg` }))
  const m: Inbound = textFrom('', { messageId: tgMsg(9010), kind: 'photo', fileRef: 'p1', fileName: 'p1.jpg', album })
  await h.chat.inbound(m)
  await flush()
  const f = finals(tgMsg(9010))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'delivered')
})

test('a command has one final outcome, command', async () => {
  const h = await withSession()
  await h.chat.inbound(textFrom('/help', { messageId: tgMsg(9020) }))
  await flush()
  assert.deepEqual(finals(tgMsg(9020)).map((o) => o.outcome), ['command'])
})

test('a message to a locked router has one final outcome, refused for locked', async () => {
  const h = await withSession()
  h.router.locked = true
  await h.chat.inbound(textFrom('hi', { messageId: tgMsg(9030) }))
  await flush()
  const f = finals(tgMsg(9030))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'refused')
  assert.equal(f[0].reason, 'locked')
})

test('a message to a session that is not connected has one final outcome, failed', async () => {
  const h = await withSession()
  // The session is live for routing, but the agent cannot hand it the message.
  h.agent.sendToSession = () => false
  await h.chat.inbound(textFrom('hi', { messageId: tgMsg(9040) }))
  await flush()
  const f = finals(tgMsg(9040))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'failed')
})

test('a start that fails has one final outcome, failed, and a warn line for the start', async () => {
  const h = await withoutSession()
  h.agent.startSession = async () => {
    throw new Error('tmux refused')
  }
  await start(h, textFrom('hello', { messageId: tgMsg(9050) }))
  await flush()
  const f = finals(tgMsg(9050))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'failed')
  const startLine = readEntries([routerLogPath()]).find((e) => e.component === 'start' && e.fields.project === 'proj')
  assert.ok(startLine, 'a start line')
  assert.equal(startLine.level, 'warn')
  assert.equal(typeof startLine.fields.ms, 'number')
})

test('a start that succeeds later: queued once, then one final outcome, delivered', async () => {
  const h = await withoutSession()
  await start(h, textFrom('hello', { messageId: tgMsg(9060) }))
  await flush()
  const token = h.agent.spawnTokens.at(-1)
  assert.ok(token, 'the start was made')
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 5151, cwd: PROJ, spawnToken: token })
  await flush()
  // The register's queue is flushed a short delay later (a timer).
  h.clock.advance(10_000)
  await flush()
  const all = outcomesOf(tgMsg(9060))
  assert.deepEqual(all.map((o) => o.outcome), ['queued', 'delivered'])
  assert.equal(finals(tgMsg(9060)).length, 1)
  const ok = readEntries([routerLogPath()]).find((e) => e.component === 'start' && e.msg === 'session started')
  assert.ok(ok, 'a success line for the start')
  assert.equal(ok.level, 'info')
  assert.equal(typeof ok.fields.ms, 'number')
  assert.equal(all[1].trace, all[0].trace, 'the queued message is delivered under its own trace')
})

test('a message that only asks for a session ends as a command, not as a lost message', async () => {
  const h = await withoutSession()
  await start(h, textFrom('', { messageId: tgMsg(9065) }))
  await flush()
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: 5152, cwd: PROJ, spawnToken: h.agent.spawnTokens.at(-1) })
  await flush()
  h.clock.advance(10_000)
  await flush()
  assert.deepEqual(outcomesOf(tgMsg(9065)).map((o) => o.outcome), ['queued', 'command'])
})

test('an addon message has one final outcome, addon', async () => {
  const h = harness({
    addons: {
      start: async () => {},
      stop: async () => {},
      list: () => [],
      general: async () => 'addon says hi',
      reply: async () => false,
    } as never,
  })
  await h.router.start()
  await h.chat.inbound(textFrom('mood', { messageId: tgMsg(9070) }))
  await flush()
  const f = finals(tgMsg(9070))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'addon')
})

test('a rate-limited message has one final outcome, dropped for the rate limit', async () => {
  const h = await withSession()
  for (let i = 0; i < INBOUND_RATE_LIMIT; i++) await h.chat.inbound(textFrom(`m${i}`, { messageId: tgMsg(9100 + i) }))
  await h.chat.inbound(textFrom('over', { messageId: tgMsg(9200) }))
  await flush()
  const f = finals(tgMsg(9200))
  assert.equal(f.length, 1)
  assert.equal(f[0].outcome, 'dropped')
  assert.equal(f[0].reason, 'rate_limit')
})

test('a socket gate drop is in the structured log with the message type, the hook name and the chain names', async () => {
  // The caller's chain is this process's own (names only). The gate itself is checked in peer.test.ts.
  const d = gateDropOf({ t: 'hook', event: 'Stop', claudePid: 999999 }, 'hook Stop: claudePid 999999 is not the caller', process.pid)
  assert.equal(d.type, 'hook')
  assert.equal(d.hook, 'Stop')
  assert.ok(d.chain.length > 0 && d.chain.every((n) => n.length > 0 && n.length <= 16), 'the chain is process names (comm, at most 15 characters)')
  runTraced(newTraceId(), () => logSocketDrop(d))
  const line = readEntries([routerLogPath()]).find((e) => e.component === 'socket' && e.msg.startsWith('dropped hook'))
  assert.ok(line, 'the drop is in the structured log')
  assert.equal(line.fields.hook, 'Stop')
  assert.equal(typeof line.fields.chain, 'string')
  assert.ok(!String(line.fields.chain).includes('999999'), 'names, not pids or arguments')
  assert.ok(line.trace, 'the drop has a trace')
})

test('the undelivered script: a sample log with a delivered, a missing, a failed and a queued message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'undelivered-'))
  try {
    const stateHome = join(dir, 'state')
    mkdirSync(join(stateHome, 'stolik', 'logs'), { recursive: true })
    const ts = (s: number) => new Date(Date.now() - (60 - s) * 1000).toISOString()
    const line = (o: Record<string, unknown>) => JSON.stringify(o)
    const rows = [
      line({ ts: ts(1), level: 'info', component: 'router', trace: 'aaaaaaaa', msg: 'inbound text in DM', message_id: 'tg:1' }),
      line({ ts: ts(2), level: 'info', component: 'inbound', trace: 'aaaaaaaa', msg: 'inbound_outcome', message_id: 'tg:1', outcome: 'delivered', session: 'proj' }),
      line({ ts: ts(3), level: 'info', component: 'router', trace: 'bbbbbbbb', msg: 'inbound text in DM', message_id: 'tg:2' }),
      line({ ts: ts(4), level: 'info', component: 'router', trace: 'cccccccc', msg: 'inbound text in DM', message_id: 'tg:3' }),
      line({ ts: ts(5), level: 'warn', component: 'inbound', trace: 'cccccccc', msg: 'inbound_outcome', message_id: 'tg:3', outcome: 'failed', reason: 'not connected', session: 'proj' }),
      line({ ts: ts(6), level: 'info', component: 'router', trace: 'dddddddd', msg: 'inbound text in DM', message_id: 'tg:4' }),
      line({ ts: ts(7), level: 'info', component: 'inbound', trace: 'dddddddd', msg: 'inbound_outcome', message_id: 'tg:4', outcome: 'queued', session: 'proj' }),
    ]
    writeFileSync(join(stateHome, 'stolik', 'logs', 'router.jsonl'), rows.join('\n') + '\n')
    let code = 0
    let out = ''
    try {
      out = execFileSync(process.execPath, [SCRIPT, '--since', '24h'], { env: { ...process.env, XDG_STATE_HOME: stateHome }, encoding: 'utf8' })
    } catch (e) {
      code = (e as { status: number }).status
      out = String((e as { stdout: string }).stdout)
    }
    assert.equal(code, 1, 'exit 1 when some messages are undelivered')
    assert.match(out, /tg:2/)
    assert.match(out, /tg:3/)
    assert.match(out, /failed/)
    assert.match(out, /tg:4/)
    assert.doesNotMatch(out, /tg:1\b/, 'a delivered message is not listed')
    assert.match(out, /aaaaaaaa|bbbbbbbb/)
    // Exit 0 when every message has a delivered outcome (no output lines).
    const cleanHome = join(dir, 'clean')
    mkdirSync(join(cleanHome, 'stolik', 'logs'), { recursive: true })
    writeFileSync(join(cleanHome, 'stolik', 'logs', 'router.jsonl'), rows[0] + '\n' + rows[1] + '\n')
    const ok = execFileSync(process.execPath, [SCRIPT, '--since', '24h'], { env: { ...process.env, XDG_STATE_HOME: cleanHome }, encoding: 'utf8' })
    assert.equal(ok.trim(), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
