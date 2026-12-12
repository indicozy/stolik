// The opencode service client (T1): the address and password from `opencode service status` and service.json, the
// session list, and the last assistant text. A fake serve on 127.0.0.1:0 checks basic auth; no real opencode or network.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { ocFetch, type OcEndpoint } from '../src/adapters/agent/opencode-http.ts'
import { resolveService, listSessions, lastAssistantText, getSession } from '../src/adapters/agent/opencode-service-client.ts'

const PW = 'pw-dummy-t1'
const HOME = '/home/test-user'
const SERVICE_JSON = `${HOME}/.config/opencode/service.json`

function basic(pw: string): string {
  return 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64')
}

type Seen = { method: string; path: string; auth: string | undefined }

// A fake serve: answers the three routes with the given bodies when the auth matches PW, else 401.
async function fakeService(t: { after: (fn: () => void) => void }, sessions: unknown, messages: unknown): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? ''
    seen.push({ method: req.method ?? '', path, auth: req.headers.authorization })
    const reply = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    if (req.headers.authorization !== basic(PW)) return reply(401, { name: 'UnauthorizedError' })
    if (path.startsWith('/api/session?')) return reply(200, sessions)
    if (path.startsWith('/api/session/') && path.includes('/message?')) return reply(200, messages)
    if (req.method === 'GET' && /^\/api\/session\/[^/?]+$/.test(path)) return reply(200, sessions)
    reply(404, { name: 'NotFound' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  return { server, port, seen }
}

// A readFile over an in-memory map; a missing path rejects like fs does.
function files(map: Record<string, string>): (p: string) => Promise<string> {
  return async (p: string) => {
    if (!(p in map)) throw new Error(`ENOENT: ${p}`)
    return map[p]
  }
}

// A run that answers with the given code and stdout.
function status(code: number, stdout: string): (argv: string[]) => Promise<{ code: number; stdout: string }> {
  return async () => ({ code, stdout })
}

// ---------- resolveService ----------

test('resolveService takes the port from the status URL and the password from service.json', async () => {
  const ep = await resolveService(
    status(0, 'opencode service running\n  URL: http://127.0.0.1:4567\n'),
    files({ [SERVICE_JSON]: JSON.stringify({ password: PW, other: 1 }) }),
    HOME,
  )
  assert.deepEqual(ep, { port: 4567, password: PW })
})

test('resolveService gives null when the status stdout has no URL', async () => {
  const ep = await resolveService(status(0, 'opencode service: not running\n'), files({ [SERVICE_JSON]: JSON.stringify({ password: PW }) }), HOME)
  assert.equal(ep, null)
})

test('resolveService gives null on a failed status, a missing service.json, or an empty password', async () => {
  const url = 'http://127.0.0.1:4567'
  assert.equal(await resolveService(status(1, url), files({ [SERVICE_JSON]: JSON.stringify({ password: PW }) }), HOME), null)
  assert.equal(await resolveService(status(0, url), files({}), HOME), null)
  assert.equal(await resolveService(status(0, url), files({ [SERVICE_JSON]: JSON.stringify({ password: '' }) }), HOME), null)
  assert.equal(await resolveService(status(0, url), files({ [SERVICE_JSON]: 'not json' }), HOME), null)
})

test('resolveService gives null, not a throw, when run itself fails with the password in its text', async () => {
  const run = async (): Promise<{ code: number; stdout: string }> => {
    throw new Error(`spawn failed for ${PW}`)
  }
  assert.equal(await resolveService(run, files({ [SERVICE_JSON]: JSON.stringify({ password: PW }) }), HOME), null)
})

// ---------- listSessions ----------

test('listSessions gives [] and no throw when the service refuses the password', async (t) => {
  const fake = await fakeService(t, [{ id: 'ses_1' }], [])
  const ep: OcEndpoint = { port: fake.port, password: 'wrong-dummy' }
  assert.deepEqual(await listSessions(ep, fetch, 5), [])
  assert.equal(fake.seen.length, 1)
  assert.equal(fake.seen[0].auth, basic('wrong-dummy'))
})

test('listSessions gives [] when nothing listens on the port', async () => {
  assert.deepEqual(await listSessions({ port: 1, password: PW }, fetch, 5), [])
})

test('listSessions maps the list, newest first, with idle preferred over updated', async (t) => {
  const body = {
    data: [
      { id: 'ses_a', title: 'First', location: { directory: '/work/a' }, time: { idle: 2000, updated: 1000 }, parentID: null },
      { id: 'ses_b', title: 'Second', location: { directory: '/work/b' }, time: { updated: 900 }, parentID: 'ses_a' },
      { id: 'ses_c', time: {} },
    ],
  }
  const fake = await fakeService(t, body, [])
  const got = await listSessions({ port: fake.port, password: PW }, fetch, 5)
  assert.deepEqual(got, [
    { id: 'ses_a', title: 'First', dir: '/work/a', lastAt: 2000, parentID: null },
    { id: 'ses_b', title: 'Second', dir: '/work/b', lastAt: 900, parentID: 'ses_a' },
    { id: 'ses_c', title: '', dir: '', lastAt: null, parentID: null },
  ])
  assert.equal(fake.seen[0].method, 'GET')
  assert.equal(fake.seen[0].path, '/api/session?limit=5&order=desc')
})

test('listSessions also takes a bare array body', async (t) => {
  const fake = await fakeService(t, [{ id: 'ses_x', title: 'X', location: { directory: '/x' }, time: { idle: 7 } }], [])
  const got = await listSessions({ port: fake.port, password: PW }, fetch, 1)
  assert.equal(got.length, 1)
  assert.equal(got[0].id, 'ses_x')
  assert.equal(got[0].lastAt, 7)
})

// ---------- getSession ----------

test('getSession reads the wrapped body { data: {...} } the live API sends', async (t) => {
  const body = { data: { id: 'ses_w', title: 'Wrapped', location: { directory: '/work/w' }, time: { idle: 5 }, parentID: null } }
  const fake = await fakeService(t, body, [])
  const got = await getSession({ port: fake.port, password: PW }, fetch, 'ses_w')
  assert.deepEqual(got, { id: 'ses_w', title: 'Wrapped', dir: '/work/w', lastAt: 5, parentID: null })
  assert.equal(fake.seen[0].path, '/api/session/ses_w')
})

test('getSession also takes the bare session object', async (t) => {
  const fake = await fakeService(t, { id: 'ses_b', location: { directory: '/b' }, time: { updated: 9 } }, [])
  const got = await getSession({ port: fake.port, password: PW }, fetch, 'ses_b')
  assert.equal(got?.id, 'ses_b')
  assert.equal(got?.dir, '/b')
  assert.equal(got?.lastAt, 9)
})

test('getSession gives null when the body has no non-empty string id', async (t) => {
  const fake = await fakeService(t, { data: { title: 'No id', location: { directory: '/n' } } }, [])
  assert.equal(await getSession({ port: fake.port, password: PW }, fetch, 'ses_n'), null)
  const empty = await fakeService(t, { data: { id: '', location: { directory: '/n' } } }, [])
  assert.equal(await getSession({ port: empty.port, password: PW }, fetch, 'ses_n'), null)
})

// ---------- lastAssistantText ----------

test('lastAssistantText joins the text parts of the first assistant message by a blank line', async (t) => {
  const messages = [
    { type: 'user', content: [{ type: 'text', text: 'the question' }] },
    {
      type: 'assistant',
      content: [
        { type: 'text', text: 'Part one.' },
        { type: 'tool', name: 'bash' },
        { type: 'text', text: 'Part two.' },
      ],
    },
    { type: 'assistant', content: [{ type: 'text', text: 'Older reply.' }] },
  ]
  const fake = await fakeService(t, [], messages)
  const got = await lastAssistantText({ port: fake.port, password: PW }, fetch, 'ses_a/b')
  assert.equal(got, 'Part one.\n\nPart two.')
  assert.equal(fake.seen[0].path, '/api/session/ses_a%2Fb/message?limit=10&order=desc')
})

test('lastAssistantText gives null when there is no assistant message', async (t) => {
  const fake = await fakeService(t, [], [{ type: 'user', content: [{ type: 'text', text: 'hi' }] }])
  assert.equal(await lastAssistantText({ port: fake.port, password: PW }, fetch, 'ses_1'), null)
})

test('lastAssistantText gives null on a refused password', async (t) => {
  const fake = await fakeService(t, [], [{ type: 'assistant', content: [{ type: 'text', text: 'x' }] }])
  assert.equal(await lastAssistantText({ port: fake.port, password: 'wrong-dummy' }, fetch, 'ses_1'), null)
})

// ---------- error text ----------

test('an ocFetch error never carries the password', async () => {
  const boom = async (): Promise<Response> => {
    throw new Error(`connect failed with ${PW}`)
  }
  await assert.rejects(ocFetch({ port: 4567, password: PW }, 'GET', '/api/session', undefined, boom), (e: Error) => {
    assert.ok(!e.message.includes(PW))
    assert.match(e.message, /\[redacted\]/)
    return true
  })
})
