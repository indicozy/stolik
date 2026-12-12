// The pi host as a child process: a fake router (unix socket), a fake OpenAI-compatible model server (127.0.0.1), and
// the real src/adapters/agent/pi-host.ts started with node --experimental-strip-types. No real model server, no router.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server, type Socket } from 'node:net'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ISOLATED_ROOT } from './helpers/isolate.ts'
import { LineConn } from '../src/adapters/channel/ipc.ts'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOST = join(REPO, 'src/adapters/agent/pi-host.ts')
const TOKEN = 'pi-spawn-token-1'
const MODEL = 'Qwen4 35B A3B'

type Diag = { router: any[]; bodies: any[]; stderr: string; stdout: string }

// Fake OpenAI-compatible server. Request without a tool result: one tool call `reply` {"text":"hi"}. Request after the
// tool result: plain text "done". Every request body is logged in `bodies`.
async function startModel(diag: Diag): Promise<{ server: HttpServer; baseUrl: string }> {
  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => (raw += c))
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end('not found')
        return
      }
      let body: any
      try {
        body = JSON.parse(raw)
      } catch {
        res.writeHead(400).end('bad json')
        return
      }
      diag.bodies.push(body)
      const sawTool = Array.isArray(body.messages) && body.messages.some((m: any) => m.role === 'tool')
      const chunks: any[] = []
      const base = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 0, model: body.model }
      if (!sawTool) {
        chunks.push({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_reply_1', type: 'function', function: { name: 'reply', arguments: '{"text":"hi"}' } }],
              },
              finish_reason: null,
            },
          ],
        })
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        chunks.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] })
        chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  return { server, baseUrl: `http://127.0.0.1:${port}/v1` }
}

// Fake router: answers register (registered), reply (reply_result ok, delivered) and close (close_result).
async function startRouter(diag: Diag, sockPath: string): Promise<{ server: Server; clients: LineConn[]; sockets: Socket[] }> {
  const clients: LineConn[] = []
  const sockets: Socket[] = []
  const server = createServer((s) => {
    sockets.push(s)
    const c = new LineConn(s)
    clients.push(c)
    c.onMessage((msg: any) => {
      diag.router.push(msg)
      if (msg.t === 'register') c.send({ t: 'registered', name: 'pi-test' })
      if (msg.t === 'reply') c.send({ t: 'reply_result', reqId: msg.reqId, ok: true, delivered: true })
      if (msg.t === 'close') c.send({ t: 'close_result', reqId: msg.reqId, ok: true })
    })
  })
  await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()))
  return { server, clients, sockets }
}

function waitFor<T>(what: string, diag: Diag, pred: () => T | undefined | false, ms = 10_000): Promise<T> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const v = pred()
      if (v) return resolve(v as T)
      if (Date.now() - start > ms) {
        return reject(
          new Error(
            `timed out waiting for ${what}\nrouter: ${JSON.stringify(diag.router)}\nmodel bodies: ${diag.bodies.length}\nhost stdout:\n${diag.stdout.slice(-3000)}\nhost stderr:\n${diag.stderr.slice(-3000)}`,
          ),
        )
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

// Starts the host with the given spec and a fresh router + model server. Everything is torn down in t.after.
async function setup(t: { after: (fn: () => void | Promise<void>) => void }, readOnly: boolean) {
  const dir = join(ISOLATED_ROOT, `pi-host-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  const sockPath = join(dir, 'router.sock')
  const diag: Diag = { router: [], bodies: [], stderr: '', stdout: '' }
  const model = await startModel(diag)
  const router = await startRouter(diag, sockPath)
  const spec = {
    cwd: dir,
    stateFile: join(dir, 'state', 'pi.sqlite'),
    model: MODEL,
    readOnly,
    pi: { baseUrl: model.baseUrl, contextWindow: 32768, maxTokens: 2048, apiKeyEnv: null },
    instructions: 'test',
  }
  let child: ChildProcess | null = null
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null
  const exited = new Promise<void>((resolve) => {
    child = spawn(process.execPath, ['--experimental-strip-types', HOST], {
      cwd: REPO,
      env: {
        ...process.env,
        STOLIK_SOCKET: sockPath,
        STOLIK_SPAWN_TOKEN: TOKEN,
        STOLIK_PI_SPEC: JSON.stringify(spec),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout?.on('data', (d) => (diag.stdout += d))
    child.stderr?.on('data', (d) => (diag.stderr += d))
    child.on('exit', (code, signal) => {
      exit = { code, signal }
      resolve()
    })
  })
  const kill = async () => {
    if (child && !exit) child.kill('SIGKILL')
    await exited
    for (const s of router.sockets) s.destroy()
    await new Promise<void>((resolve) => router.server.close(() => resolve()))
    await new Promise<void>((resolve) => model.server.close(() => resolve()))
  }
  t.after(kill)
  return {
    diag,
    child: () => child,
    exitInfo: () => exit,
    exited,
    client: () => router.clients[0],
    stop: async (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
      const started = Date.now()
      child?.kill('SIGTERM')
      await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error('host did not exit within 10 s after SIGTERM')), 10_000)),
      ])
      assert.ok(Date.now() - started < 10_000)
      return exit!
    },
  }
}

test('pi host: register, one inbound turn with a reply tool call, busy on and off, exit 0 on SIGTERM', { timeout: 30_000 }, async (t) => {
  const h = await setup(t, false)
  const reg = await waitFor('register', h.diag, () => h.diag.router.find((m) => m.t === 'register'))
  assert.equal(reg.agent, 'pi', JSON.stringify(reg))
  assert.equal(reg.spawnToken, TOKEN)
  await waitFor('client', h.diag, () => h.client())
  h.client().send({ t: 'inbound', content: 'hello', meta: { chat_app: 'telegram', chat_id: '1' } })

  await waitFor('turn busy=true', h.diag, () => h.diag.router.find((m) => m.t === 'turn' && m.busy === true))
  const reply = await waitFor('reply', h.diag, () => h.diag.router.find((m) => m.t === 'reply'))
  assert.equal(reply.text, 'hi', JSON.stringify(reply))
  await waitFor('turn busy=false', h.diag, () => h.diag.router.find((m) => m.t === 'turn' && m.busy === false))
  // The model saw the header plus the owner's text.
  const first = h.diag.bodies[0]
  assert.ok(first, 'model got no request')
  assert.ok(JSON.stringify(first.messages).includes('hello'), JSON.stringify(first.messages))

  const ex = await h.stop()
  assert.equal(ex.code, 0, `exit ${JSON.stringify(ex)} stderr: ${h.diag.stderr.slice(-2000)}`)
})

test('pi host: read-only spec sends the read tool and the stolik tools, no bash, write or edit', { timeout: 30_000 }, async (t) => {
  const h = await setup(t, true)
  await waitFor('register', h.diag, () => h.diag.router.find((m) => m.t === 'register'))
  await waitFor('client', h.diag, () => h.client())
  h.client().send({ t: 'inbound', content: 'look around', meta: { chat_app: 'telegram', chat_id: '1' } })
  await waitFor('model request', h.diag, () => h.diag.bodies.length > 0)
  const names: string[] = (h.diag.bodies[0].tools ?? []).map((x: any) => x.function?.name ?? x.name)
  assert.ok(names.includes('read'), `tools: ${names.join(', ')}`)
  assert.ok(names.includes('reply'), `tools: ${names.join(', ')}`)
  assert.ok(names.includes('read_message'), `tools: ${names.join(', ')}`)
  assert.ok(names.includes('close_session'), `tools: ${names.join(', ')}`)
  assert.ok(!names.includes('bash'), `tools: ${names.join(', ')}`)
  assert.ok(!names.includes('write'), `tools: ${names.join(', ')}`)
  assert.ok(!names.includes('edit'), `tools: ${names.join(', ')}`)
  const ex = await h.stop()
  assert.equal(ex.code, 0, `exit ${JSON.stringify(ex)} stderr: ${h.diag.stderr.slice(-2000)}`)
})
