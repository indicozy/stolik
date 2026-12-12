// The opencode desk backend (T4a): attach and the attached file, prompts to the service, and the turn facts as events.
// A fake service on 127.0.0.1:0 scripts the SSE body and answers the prompt; the password is a dummy. No real opencode.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpencodeServiceBackend } from '../src/adapters/agent/opencode-service.ts'
import type { AgentEvent, SocketHandler } from '../src/ports.ts'

const PW = 'pw-dummy-t4a'
const HANDLER: SocketHandler = { message() {}, close() {} }

function basic(pw: string): string {
  return 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64')
}

type Seen = { method: string; path: string; auth: string | undefined; body: any }
// sessions: idle time per session id, or 'gone' (404). active: ids that run now. version: GET /api/info. eventStatus: the stream's status.
type Cfg = {
  promptStatus?: number
  afterPrompt?: object[]
  sessions?: Record<string, number | 'gone'>
  active?: string[]
  version?: string
  eventStatus?: number
}

// A fake service: GET /api/event keeps its SSE response open (send pushes events into it); POST .../prompt answers
// { data: { id: 'inb_1' } } and then pushes cfg.afterPrompt into the stream, 100 ms later (the answer comes first, as it does live).
// drop() ends the open stream, as a lost connection does.
async function fakeService(t: { after: (fn: () => void) => void }, cfg: Cfg = {}) {
  const seen: Seen[] = []
  let stream: ServerResponse | null = null
  const send = (events: object[]) => {
    for (const e of events) stream?.write(`data: ${JSON.stringify(e)}\n\n`)
  }
  const drop = () => stream?.end()
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const method = req.method ?? ''
      const path = req.url ?? ''
      const body = raw === '' ? undefined : JSON.parse(raw)
      seen.push({ method, path, auth: req.headers.authorization, body })
      if (req.headers.authorization !== basic(PW)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        return res.end('{"name":"UnauthorizedError"}')
      }
      if (method === 'GET' && path === '/api/info') {
        return res.end(JSON.stringify({ version: cfg.version ?? '2.2.6', pid: 1, urls: [] }))
      }
      if (method === 'GET' && path === '/api/session/active') {
        const running = Object.fromEntries((cfg.active ?? []).map((id) => [id, { id }]))
        return res.end(JSON.stringify({ data: running }))
      }
      const m = /^\/api\/session\/([^/?]+)$/.exec(path)
      if (method === 'GET' && m) {
        const state = cfg.sessions?.[m[1]] ?? 0
        if (state === 'gone') {
          res.writeHead(404, { 'content-type': 'application/json' })
          return res.end('{}')
        }
        return res.end(JSON.stringify({ data: { id: m[1], time: { idle: state } } }))
      }
      if (method === 'GET' && path.startsWith('/api/event') && cfg.eventStatus) {
        res.writeHead(cfg.eventStatus, { 'content-type': 'application/json' })
        return res.end('{}')
      }
      if (method === 'GET' && path.startsWith('/api/event')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': open\n\n')
        stream = res
        res.on('close', () => {
          if (stream === res) stream = null
        })
        return
      }
      if (method === 'POST' && path.endsWith('/prompt')) {
        res.writeHead(cfg.promptStatus ?? 200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(cfg.promptStatus ? { name: 'Failed' } : { data: { id: 'inb_1' } }))
        if (cfg.afterPrompt) setTimeout(() => send(cfg.afterPrompt ?? []), 100)
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { port, seen, send, drop, cfg, streamUp: () => stream !== null }
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'oc-service-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A backend on the fake service, with its events and undelivered reports collected.
// The port comes from `port()` on every connect, so a test can point the reconnect at another service.
function backendFor(t: { after: (fn: () => void) => void }, port: number | (() => number), stateDir: string, onUnattachedHook?: (id: string) => void) {
  const events: AgentEvent[] = []
  const errors: Array<{ key: unknown; reason: string }> = []
  const unattached: string[] = []
  const notices: string[] = []
  const resolves = { n: 0 }
  const portOf = typeof port === 'number' ? () => port : port
  const backend = new OpencodeServiceBackend({
    stateDir,
    resolve: async () => {
      resolves.n++
      return { port: portOf(), password: PW }
    },
    onDeliveryError: (key, reason) => errors.push({ key, reason }),
    onUnattached: (id) => {
      unattached.push(id)
      onUnattachedHook?.(id)
    },
    onNotice: (text) => notices.push(text),
    sleep: (_ms, signal) => new Promise((r) => setTimeout(r, signal.aborted ? 0 : 10)),
  })
  backend.onEvent((e) => events.push(e))
  t.after(() => void backend.stop())
  return { backend, events, errors, unattached, notices, resolves }
}

const enqueued = (sessionID: string, inboxID: string, text: string) => ({ type: 'session.inbox.enqueued', data: { sessionID, inboxID, text } })
const started = (sessionID: string) => ({ type: 'session.execution.started', data: { sessionID } })
const textEnded = (sessionID: string, text: string) => ({ type: 'session.text.ended', data: { sessionID, text } })
const succeeded = (sessionID: string) => ({ type: 'session.execution.succeeded', data: { sessionID } })

test('attach, then a prompt posts the path and body with no header text', async (t) => {
  const svc = await fakeService(t)
  const { backend } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  assert.equal(key, 'oc:ses_1')
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  assert.equal(backend.sendToSession(key, 'hi there', {}), true)
  await waitFor(() => svc.seen.some((s) => s.method === 'POST'))
  const post = svc.seen.find((s) => s.method === 'POST')!
  assert.equal(post.path, '/api/session/ses_1/prompt')
  assert.equal(post.auth, basic(PW))
  assert.deepEqual(post.body, { text: 'hi there', delivery: 'queue' })
  assert.ok(!String(post.body.text).includes('[stolik]'))
})

test('the probed sequence emits user-prompted then turn-ended with fromChat true', async (t) => {
  const svc = await fakeService(t, {
    afterPrompt: [enqueued('ses_1', 'inb_1', 'hi'), started('ses_1'), textEnded('ses_1', 'ok.'), succeeded('ses_1')],
  })
  const { backend, events, errors } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  backend.sendToSession(key, 'hi', {})
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  assert.deepEqual(
    events.map((e) => e.type),
    ['user-prompted', 'turn-ended'],
  )
  assert.deepEqual(events[1], { type: 'turn-ended', key, stopHookActive: false, lastMessage: 'ok.', fromChat: true, keepPending: false })
  assert.deepEqual(errors, [])
})

test('a prompt from the desk itself gives fromChat false', async (t) => {
  const svc = await fakeService(t)
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.send([enqueued('ses_1', 'inb_desk', 'from desk'), started('ses_1'), textEnded('ses_1', 'done.'), succeeded('ses_1')])
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  assert.deepEqual(events[1], { type: 'turn-ended', key, stopHookActive: false, lastMessage: 'done.', fromChat: false, keepPending: false })
})

test('a failed or interrupted turn is an opencode_failed notification', async (t) => {
  const svc = await fakeService(t)
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.send([
    started('ses_1'),
    { type: 'session.execution.failed', data: { sessionID: 'ses_1', error: { message: 'boom' } } },
    started('ses_1'),
    { type: 'session.execution.interrupted', data: { sessionID: 'ses_1' } },
  ])
  await waitFor(() => events.filter((e) => e.type === 'notification').length === 2)
  assert.deepEqual(events.slice(1), [
    { type: 'notification', key, notificationType: 'opencode_failed', message: 'boom' },
    { type: 'user-prompted', key },
    { type: 'notification', key, notificationType: 'opencode_failed', message: 'interrupted' },
  ])
})

test('a turn for a session that is not attached goes to onUnattached', async (t) => {
  const svc = await fakeService(t)
  const { backend, events, unattached } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.send([started('ses_other'), succeeded('ses_other')])
  // One report per fact (the start and the end).
  await waitFor(() => unattached.length >= 2)
  assert.deepEqual(unattached, ['ses_other', 'ses_other'])
  assert.deepEqual(events, [])
})

test('the attached file is 0600 and reloads; detach is saved too', async (t) => {
  const dir = tempDir(t)
  const svc = await fakeService(t)
  const first = backendFor(t, svc.port, dir).backend
  first.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  const file = join(dir, 'opencode-attached.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const again = backendFor(t, svc.port, dir).backend
  assert.deepEqual(again.attached(), [{ key: 'oc:ses_1', id: 'ses_1', dir: '/work/a', title: 'A' }])
  assert.equal(again.isConnected('oc:ses_1'), false)
  again.detach('oc:ses_1')
  assert.deepEqual(backendFor(t, svc.port, dir).backend.attached(), [])
})

test('a refused prompt is reported without the password', async (t) => {
  const svc = await fakeService(t, { promptStatus: 500 })
  const { backend, errors } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  assert.equal(backend.sendToSession(key, 'hi', {}), true)
  await waitFor(() => errors.length === 1)
  assert.deepEqual(errors, [{ key, reason: 'HTTP 500' }])
  assert.ok(!JSON.stringify(errors).includes(PW))
})

test('sendToSession is false for a session that is not attached or while no stream is up', async (t) => {
  const svc = await fakeService(t)
  const { backend } = backendFor(t, svc.port, tempDir(t))
  assert.equal(backend.sendToSession('oc:ses_1', 'hi', {}), false)
  backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  assert.equal(backend.sendToSession('oc:ses_1', 'hi', {}), false)
  assert.equal(svc.seen.length, 0)
})

test('a turn that ended while the stream was down is emitted once across two reconnects', async (t) => {
  const svc1 = await fakeService(t, { sessions: { ses_1: 100 } })
  const svc2 = await fakeService(t, { sessions: { ses_1: 200 } })
  let current = svc1.port
  const { backend, events, resolves } = backendFor(t, () => current, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  const before = resolves.n
  // The turn ends while the stream is down (idle moves to 200), and the reconnect goes to a new service.
  svc1.drop()
  current = svc2.port
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  assert.ok(resolves.n > before, 'resolve is called again on reconnect')
  await waitFor(() => svc2.streamUp())
  // A second reconnect: the same idle time is not emitted again.
  svc2.drop()
  await waitFor(() => svc2.seen.filter((s) => s.path === '/api/session/ses_1').length >= 2)
  await waitFor(() => svc2.streamUp())
  assert.deepEqual(
    events.filter((e) => e.type === 'turn-ended'),
    [{ type: 'turn-ended', key, stopHookActive: false, lastMessage: null, fromChat: false, keepPending: false }],
  )
})

test('a session deleted while the desk was away is closed and detached', async (t) => {
  const svc = await fakeService(t, { sessions: { ses_1: 0 } })
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.cfg.sessions = { ses_1: 'gone' }
  svc.drop()
  await waitFor(() => events.some((e) => e.type === 'session-closed'))
  assert.deepEqual(events, [{ type: 'session-closed', key }])
  assert.deepEqual(backend.attached(), [])
})

test('a 404 on the stream gives one API-changed notice, however often it retries', async (t) => {
  const svc = await fakeService(t)
  const { backend, notices } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.cfg.eventStatus = 404
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path.startsWith('/api/event')).length >= 4)
  assert.deepEqual(notices, ['opencode API changed (version 2.2.6): desk sessions may not work'])
})

test('a changed service version gives one notice', async (t) => {
  const svc = await fakeService(t)
  const { backend, notices } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  svc.cfg.version = '2.3.0'
  svc.drop()
  await waitFor(() => notices.length === 1)
  await waitFor(() => svc.streamUp())
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path === '/api/info').length >= 3)
  await waitFor(() => svc.streamUp())
  assert.deepEqual(notices, ['opencode API changed (version 2.3.0): desk sessions may not work'])
})

test('a detach, a turn while detached, then a re-attach: the reconnect emits no catch-up turn-ended', async (t) => {
  const svc = await fakeService(t, { sessions: { ses_1: 100 } })
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  backend.detach(key)
  // The desk turn ends while the session is detached (idle moves to 200), then the session is attached again.
  svc.cfg.sessions = { ses_1: 200 }
  backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await new Promise((r) => setTimeout(r, 50))
  const before = svc.seen.filter((s) => s.path === '/api/session/ses_1').length
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path === '/api/session/ses_1').length > before)
  await waitFor(() => svc.streamUp())
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(events.filter((e) => e.type === 'turn-ended'), [])
})

test('a catch-up turn-ended and the buffered live end of the same turn give one turn-ended', async (t) => {
  const svc = await fakeService(t, { sessions: { ses_1: 100 } })
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  // The turn ends while the stream is down: the catch-up emits it on the reconnect.
  const before = svc.seen.filter((s) => s.path === '/api/session/ses_1').length
  svc.cfg.sessions = { ses_1: 200 }
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path === '/api/session/ses_1').length > before)
  await waitFor(() => svc.streamUp())
  // The same end arrives again on the new stream, with no started for it since the connect.
  svc.send([succeeded('ses_1')])
  await new Promise((r) => setTimeout(r, 150))
  assert.deepEqual(events.filter((e) => e.type === 'turn-ended'), [
    { type: 'turn-ended', key, stopHookActive: false, lastMessage: null, fromChat: false, keepPending: false },
  ])
})

test('a catch-up end on connection 1, a drop before its live copy: the reconnect keeps the mark, one turn-ended', async (t) => {
  const svc = await fakeService(t, { sessions: { ses_1: 100 } })
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  // The baseline (idle 100) is read at attach; the turn then ends before the first connection's catch-up runs.
  await waitFor(() => svc.seen.some((s) => s.path === '/api/session/ses_1'))
  svc.cfg.sessions = { ses_1: 200 }
  await backend.start(HANDLER)
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  const before = svc.seen.filter((s) => s.path === '/api/session/ses_1').length
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path === '/api/session/ses_1').length > before)
  await waitFor(() => svc.streamUp())
  svc.send([succeeded('ses_1')])
  await new Promise((r) => setTimeout(r, 150))
  assert.deepEqual(events.filter((e) => e.type === 'turn-ended'), [
    { type: 'turn-ended', key, stopHookActive: false, lastMessage: null, fromChat: false, keepPending: false },
  ])
})

test('a mark from an earlier connection is dropped when the session runs during the reconnect: a new turn ends', async (t) => {
  const svc = await fakeService(t, { sessions: { ses_1: 100 } })
  const { backend, events } = backendFor(t, svc.port, tempDir(t))
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await waitFor(() => svc.seen.some((s) => s.path === '/api/session/ses_1'))
  svc.cfg.sessions = { ses_1: 200 }
  await backend.start(HANDLER)
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  // A new turn runs while the stream is down: the reconnect sees the session active, so its end is a new one.
  svc.cfg.active = ['ses_1']
  const before = svc.seen.filter((s) => s.path === '/api/session/ses_1').length
  svc.drop()
  await waitFor(() => svc.seen.filter((s) => s.path === '/api/session/ses_1').length > before)
  await waitFor(() => svc.streamUp())
  svc.cfg.active = []
  svc.send([succeeded('ses_1')])
  await waitFor(() => events.filter((e) => e.type === 'turn-ended').length === 2)
  const ends = events.filter((e) => e.type === 'turn-ended')
  assert.equal(ends.length, 2)
  assert.equal(ends[1].key, key)
})

test('a fact that throws is logged and skipped: the rest of its chunk and the stream go on', async (t) => {
  const svc = await fakeService(t)
  const { backend, events } = backendFor(t, svc.port, tempDir(t), () => {
    throw new Error('handler broke')
  })
  const key = backend.attach({ id: 'ses_1', dir: '/work/a', title: 'A' })
  await backend.start(HANDLER)
  await waitFor(() => backend.isConnected(key))
  // An unattached session's start throws in the handler; the attached session's start and end in the same chunk still come through.
  svc.send([started('ses_other'), started('ses_1'), succeeded('ses_1')])
  await waitFor(() => events.some((e) => e.type === 'turn-ended'))
  assert.deepEqual(
    events.map((e) => e.type),
    ['user-prompted', 'turn-ended'],
  )
  assert.equal(svc.seen.filter((s) => s.path === '/api/event' || s.path.startsWith('/api/event?')).length, 1)
})

