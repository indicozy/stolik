// The opencode turn state from its event stream: applyEvent, the SSE parser, busyFromActive, and OcEventStream against a real
// node:http SSE server on 127.0.0.1 (Basic auth checked, a dropped connection reconnects and re-syncs from /api/session/active).
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  applyEvent,
  busyFromActive,
  initialActivity,
  OcEventStream,
  SseParser,
  type OcActivityState,
} from '../src/adapters/agent/opencode-events.ts'
import { basicAuth } from '../src/adapters/agent/opencode-http.ts'

const SID = 'ses_main'
const ev = (type: string, sessionID: string = SID) => ({ type, data: { sessionID } })
const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`

function step(state: OcActivityState, evt: unknown, now: number): OcActivityState {
  return applyEvent(state, evt, now)
}

test('applyEvent: a turn start sets busy and every turn end clears it', () => {
  for (const end of ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle']) {
    let s = initialActivity(SID, 1)
    s = step(s, ev('session.execution.started'), 2)
    assert.equal(s.busy, true, 'busy after started')
    assert.equal(s.lastActiveAt, 2)
    s = step(s, ev(end), 3)
    assert.equal(s.busy, false, `idle after ${end}`)
    assert.equal(s.lastActiveAt, 3)
  }
})

test('applyEvent: step, text and tool events are activity only, they do not change busy', () => {
  let s = initialActivity(SID, 1)
  s = step(s, ev('session.step.started'), 5)
  assert.deepEqual(s, { sessionId: SID, busy: false, lastActiveAt: 5 })
  s = step(s, ev('message.part.text'), 9)
  assert.deepEqual(s, { sessionId: SID, busy: false, lastActiveAt: 9 })
  s = step(s, ev('message.part.tool'), 12)
  assert.deepEqual(s, { sessionId: SID, busy: false, lastActiveAt: 12 })
  s = step(s, ev('session.execution.started'), 13)
  s = step(s, ev('message.part.text'), 15)
  assert.deepEqual(s, { sessionId: SID, busy: true, lastActiveAt: 15 }, 'activity during a turn keeps it busy')
})

test('applyEvent: events of another session, or malformed ones, change nothing', () => {
  const s = step(initialActivity(SID, 1), ev('session.execution.started'), 2)
  assert.equal(step(s, ev('session.execution.succeeded', 'ses_other'), 3), s)
  assert.equal(step(s, ev('session.idle', 'ses_other'), 3), s)
  assert.equal(step(s, { type: 'session.idle' }, 3), s, 'no data')
  assert.equal(step(s, { type: 7, data: { sessionID: SID } }, 3), s, 'type not a string')
  assert.equal(step(s, null, 3), s)
  assert.equal(step(s, 'session.idle', 3), s)
})

test('busyFromActive: a session with an entry in the active set is busy, an absent one is idle', () => {
  assert.equal(busyFromActive({ data: { [SID]: { id: SID } } }, SID), true)
  assert.equal(busyFromActive({ data: { other: {} } }, SID), false)
  assert.equal(busyFromActive({ data: {} }, SID), false)
  assert.equal(busyFromActive({}, SID), false)
  assert.equal(busyFromActive(null, SID), false)
  assert.equal(busyFromActive({ data: null }, SID), false)
})

test('SseParser: a frame split across chunks is completed by the next chunk', () => {
  const p = new SseParser()
  assert.deepEqual(p.feed('data: {"a"'), [])
  assert.deepEqual(p.feed(':1}\n'), [], 'line without its blank line is not an event yet')
  assert.deepEqual(p.feed('\n'), ['{"a":1}'])
})

test('SseParser: several data lines make one payload joined by newlines; no space after the colon is fine', () => {
  const p = new SseParser()
  assert.deepEqual(p.feed('data: line one\ndata: line two\n\ndata:x\n\n'), ['line one\nline two', 'x'])
})

test('SseParser: heartbeat comments and fields other than data are ignored', () => {
  const p = new SseParser()
  assert.deepEqual(p.feed(': heartbeat\n\n'), [])
  assert.deepEqual(p.feed('event: session.idle\nid: 4\n\n'), [], 'an event with no data is not a payload')
  assert.deepEqual(p.feed(': heartbeat\ndata: {"b":2}\n: heartbeat\n\n'), ['{"b":2}'])
})

test('SseParser: a CRLF split between chunks is one line break, and CRLF frames parse', () => {
  const p = new SseParser()
  assert.deepEqual(p.feed('data: x\r'), [], 'a trailing CR waits for its LF')
  assert.deepEqual(p.feed('\n\r\n'), ['x'])
  assert.deepEqual(p.feed('data: y\r\n\r\n'), ['y'])
})

// A server that plays the opencode event endpoints. `active` is the /api/session/active body; each /api/event request is one
// numbered connection, held open until the test ends it (`ends[n]`) or writes to it (`conns[n]`).
async function sseServer(password: string) {
  const want = basicAuth(password)
  const active: Record<string, unknown> = {}
  const conns: ServerResponse[] = []
  const ends: Array<() => void> = []
  let authFailures = 0
  let activeReads = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== want) {
      authFailures++
      res.writeHead(401).end()
      return
    }
    if (req.url === '/api/session/active') {
      activeReads++
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: active }))
      return
    }
    if (req.url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(': heartbeat\n\n')
      res.flushHeaders()
      conns.push(res)
      ends.push(() => res.end())
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    active,
    conns,
    ends,
    get authFailures() {
      return authFailures
    },
    get activeReads() {
      return activeReads
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

test('OcEventStream: syncs on connect, applies events, re-syncs after a server close, and stops without reconnecting', async () => {
  const PW = 'pw-events-1'
  const srv = await sseServer(PW)
  const errors: string[] = []
  const stream = new OcEventStream({
    endpoint: { port: srv.port, password: PW },
    sessionId: SID,
    now: () => 1000,
    minBackoffMs: 10,
    maxBackoffMs: 50,
    onError: (t) => errors.push(t),
  })
  assert.equal(stream.snapshot(), null, 'no state before the first sync')
  const done = stream.start()
  try {
    // Phase 1: the server reports no active session at connect time, so the sync sets idle; then a started event sets busy.
    await until(() => srv.conns.length === 1, 'first connection')
    await until(() => stream.snapshot() !== null, 'first sync')
    assert.equal(stream.snapshot()?.busy, false)
    srv.conns[0].write(frame(ev('session.execution.started')))
    await until(() => stream.snapshot()?.busy === true, 'busy from a started event')
    assert.equal(stream.snapshot()?.lastActiveAt, 1000)

    // Phase 2: the turn ends while the stream is down (its events are lost). The reconnect re-syncs and clears busy.
    // The active list has no entry for SID, so the re-sync after the reconnect reports idle.
    srv.ends[0]()
    await until(() => srv.conns.length === 2 && stream.snapshot()?.busy === false, 'busy cleared by the re-sync after reconnect ')
    assert.equal(srv.activeReads, 2, 'one sync per connection')

    // Phase 3: an event on the open second connection is applied.
    srv.conns[1].write(frame(ev('session.execution.started')))
    await until(() => stream.snapshot()?.busy === true, 'busy from an event on the second connection')

    // Phase 4: stop ends the loop; nothing reconnects afterwards.
    stream.stop()
    await done
    const seen = srv.conns.length
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(srv.conns.length, seen, 'no reconnect after stop')
    assert.equal(srv.authFailures, 0, 'every request carried the Basic auth header')
    assert.deepEqual(errors, [], 'no failures were reported')
  } finally {
    stream.stop()
    await srv.close()
  }
})

test('OcEventStream: a wrong password is refused, reported without the password, and retried', async () => {
  const srv = await sseServer('right-pw')
  const errors: string[] = []
  const stream = new OcEventStream({
    endpoint: { port: srv.port, password: 'wrong-pw' },
    sessionId: SID,
    now: () => 1,
    minBackoffMs: 10,
    maxBackoffMs: 20,
    onError: (t) => errors.push(t),
  })
  const done = stream.start()
  try {
    await until(() => srv.authFailures >= 2, 'two refused connects')
    assert.equal(errors.length, 1, 'one report for the outage, however many retries')
    assert.ok(errors[0].includes('HTTP 401'), errors[0])
    assert.ok(errors.every((t) => !t.includes('wrong-pw')), 'the password never reaches the report')
    assert.equal(stream.snapshot(), null)
  } finally {
    stream.stop()
    await done
    await srv.close()
  }
})

test('OcEventStream: a dead serve is reported once per outage; the next outage is reported again', async () => {
  let up = false
  let attempts = 0
  const errors: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    attempts++
    if (!up) throw new TypeError('fetch failed')
    if (String(input).endsWith('/api/event')) return new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200 })
    return new Response(JSON.stringify({ data: {} }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const stream = new OcEventStream({
    endpoint: { port: 1, password: 'pw-outage' },
    sessionId: SID,
    fetchImpl,
    now: () => 1000,
    minBackoffMs: 1,
    maxBackoffMs: 1,
    onError: (t) => errors.push(t),
  })
  const done = stream.start()
  try {
    await until(() => attempts >= 4, 'several failed connects during the outage')
    assert.equal(errors.length, 1, 'one warn for the whole outage')
    up = true
    await until(() => stream.snapshot() !== null, 'the sync after the outage')
    up = false
    await until(() => errors.length === 2, 'the second outage is reported')
    assert.equal(errors.length, 2)
  } finally {
    stream.stop()
    await done
  }
})
