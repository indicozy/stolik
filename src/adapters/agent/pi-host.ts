// The pi engine host: one process per pi session. It runs a pi-durable conversation on one SQLite file and talks to
// the stolik router over the same socket as the channel server. Started by the pi backend (stage 6a2) with the env
// STOLIK_SPAWN_TOKEN and STOLIK_PI_SPEC (see pi-core.ts PiSpec). Exits 3 when pi-durable is not installed.
import { createConnection, type Socket } from 'node:net'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { LineConn } from '../channel/ipc.ts'
import { SOCKET_PATH } from '../../config.ts'
import type { ChClose, ChReply, RtCloseResult, RtReplyResult } from '../channel/protocol.ts'
import {
  parsePiSpec,
  inboundText,
  replyTool,
  closeSessionTool,
  readMessage,
  resolveApiKey,
  turnMessage,
  type Send,
  type TurnMsg,
} from './pi-core.ts'

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 15000
const REPLY_TIMEOUT_MS = 120_000
const PKG_HINT = 'pi-durable is not installed (npm i @earendil-works/pi-durable@1.8.0)'

const log = (msg: string): void => console.log(`[pi-host ${new Date().toISOString()}] ${msg}`)

// Loads the optional packages. Any failure to load them is "not installed": one line, exit 3.
async function loadPi(): Promise<any> {
  try {
    const [durable, tools, env, sqlite, ctx, ai, openai, schema] = await Promise.all([
      import('@earendil-works/pi-durable'),
      import('@earendil-works/pi-durable/tools'),
      import('@earendil-works/pi-durable/env/node'),
      import('@earendil-works/pi-durable/storage/sqlite/node'),
      import('@earendil-works/chord/context'),
      import('@earendil-works/pi-ai/models'),
      import('@earendil-works/pi-ai/api/openai-completions.lazy'),
      import('@earendil-works/pi-schema'),
    ])
    return { ...durable, ...tools, ...env, ...sqlite, ...ctx, ...ai, ...openai, ...schema }
  } catch (err) {
    console.error(PKG_HINT)
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(3)
  }
}

async function main(): Promise<void> {
  let spec
  try {
    spec = parsePiSpec(process.env.STOLIK_PI_SPEC)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(2)
  }
  const pi = await loadPi()
  const ctx = pi.BACKGROUND_CONTEXT
  const apiKey = resolveApiKey(spec, process.env)
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

  // Model server: one OpenAI-compatible provider under the id `stolik`.
  const models = pi.createModels()
  models.setProvider(
    pi.createProvider({
      id: 'stolik',
      name: 'stolik',
      baseUrl: spec.pi.baseUrl,
      auth: { apiKey: { name: 'stolik', resolve: async () => ({ auth: { apiKey }, source: 'stolik' }) } },
      api: pi.openAICompletionsApi(),
      models: [
        {
          id: spec.model,
          name: spec.model,
          api: 'openai-completions',
          provider: 'stolik',
          baseUrl: spec.pi.baseUrl,
          input: ['text'],
          cost: zero,
          reasoning: true,
          contextWindow: spec.pi.contextWindow,
          maxTokens: spec.pi.maxTokens,
        },
      ],
    } as any),
  )

  // Router connection. `send` waits for the router's answer by reqId; a dropped connection rejects the waiters.
  let conn: LineConn | null = null
  let socket: Socket | null = null
  const pending = new Map<string, { resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  const send: Send = (msg: ChReply | ChClose) =>
    new Promise<RtReplyResult | RtCloseResult>((resolve, reject) => {
      if (!conn) return reject(new Error('not connected to the stolik router'))
      const timer = setTimeout(() => {
        pending.delete(msg.reqId)
        reject(new Error('the stolik router did not answer in time'))
      }, REPLY_TIMEOUT_MS)
      pending.set(msg.reqId, { resolve, reject, timer })
      conn.send(msg)
    })

  // Tools: read-only sessions get the read tool only; coding sessions get the coding tools. The stolik tools are always on.
  const S = pi
  const stolik = pi.defineExtension({
    name: 'stolik',
    tools: [
      pi.defineTool({
        name: 'reply',
        description:
          'Send a message to the owner in their chat app. kind: "response" (default) answers the owner; "requested" when the owner asked to be pinged; "proactive" for unprompted updates, which are dropped unless the owner is away.',
        parameters: S.obj({ text: S.str(), kind: S.opt(S.str()), level: S.opt(S.str()) }),
        replay: 'unsafe',
        execute: async (args: any) => replyTool(args, send),
      }),
      pi.defineTool({
        name: 'read_message',
        description: "Read an earlier message from the owner's chat log: a Telegram id, tg:<id>, or a t.me link.",
        parameters: S.obj({ ref: S.str(), chain: S.opt(S.int({ minimum: 0, maximum: 10 })) }),
        replay: 'unsafe',
        execute: async (args: any) => readMessage(args),
      }),
      pi.defineTool({
        name: 'close_session',
        description: 'End this session. Use only when the owner asks you to close or quit yourself.',
        parameters: S.obj({}),
        replay: 'unsafe',
        execute: async () => closeSessionTool(send),
      }),
    ],
  })
  const registry = pi.createRegistry()
  // createReadTool() is a single tool, not an extension: wrap it so install() takes it.
  registry.install(spec.readOnly ? pi.defineExtension({ name: 'stolik-read', tools: [pi.createReadTool()] }) : pi.CodingTools)
  registry.install(stolik)

  mkdirSync(dirname(spec.stateFile), { recursive: true })
  const storage = await pi.openNodeSqliteStorage(spec.stateFile)
  const harness = await pi.Harness.open(
    storage,
    { models, registry, env: ({ cwd }: { cwd?: string }) => new pi.NodeExecutionEnv({ cwd: cwd ?? process.cwd() }) } as any,
    ctx,
  )
  const root = await harness.root(ctx, {
    agent: { model: { provider: 'stolik', modelId: spec.model }, cwd: spec.cwd, instructions: spec.instructions },
  })
  // Resumed session: continue the unfinished work in the state file. Nothing is submitted.
  if (spec.resume) {
    harness.resume()
    log('resumed unfinished work')
  }

  // Busy state: sent to the router on every change, and again on each reconnect.
  let lastBusy: boolean | null = null
  const sendTurn = (m: TurnMsg | null): void => {
    if (m) lastBusy = m.busy
    if (m && conn) conn.send(m)
  }

  const onRouterMessage = (msg: any): void => {
    switch (msg.t) {
      case 'registered':
        log(`registered with router as ${msg.name}`)
        return
      case 'reply_result':
      case 'close_result': {
        const p = pending.get(msg.reqId)
        if (!p) return
        pending.delete(msg.reqId)
        clearTimeout(p.timer)
        p.resolve(msg)
        return
      }
      case 'inbound':
        root
          .submit({ type: 'input', content: inboundText(String(msg.content ?? '')), whenBusy: 'steer' }, ctx)
          .catch((err: unknown) => log(`submit failed: ${err instanceof Error ? err.message : String(err)}`))
        return
      default:
        return
    }
  }

  // Socket loop: as the channel server (backoff 1 s to 15 s, register on each connect).
  let backoffMs = RECONNECT_MIN_MS
  let stopping = false
  let reconnectTimer: NodeJS.Timeout | null = null
  const connect = (): void => {
    if (stopping) return
    const s = createConnection(SOCKET_PATH)
    const c = new LineConn(s)
    let closed = false
    c.onMessage(onRouterMessage)
    s.on('connect', () => {
      conn = c
      socket = s
      backoffMs = RECONNECT_MIN_MS
      const spawnToken = process.env.STOLIK_SPAWN_TOKEN ? { spawnToken: process.env.STOLIK_SPAWN_TOKEN } : {}
      c.send({ t: 'register', claudePid: null, agent: 'pi', agentPid: process.pid, cwd: spec.cwd, ...spawnToken })
      if (lastBusy !== null) c.send({ t: 'turn', busy: lastBusy, at: Date.now() })
    })
    s.on('error', (err) => log(`router socket error: ${err.message}`))
    s.on('close', () => {
      if (closed) return
      closed = true
      if (conn === c) conn = null
      for (const [id, p] of pending) {
        clearTimeout(p.timer)
        p.reject(new Error('the stolik router disconnected'))
        pending.delete(id)
      }
      if (stopping || reconnectTimer) return
      const delay = backoffMs
      backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        connect()
      }, delay)
    })
  }

  // Busy changes of the conversation.
  const watch = await root.watch(ctx)
  watch.start(async (call: any) => {
    if (call.kind !== 'value') return
    sendTurn(turnMessage(lastBusy, call.value.docs['pi.live'], Date.now()))
  })

  let shuttingDown = false
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    stopping = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    log('shutting down')
    try {
      await root.abort(ctx)
    } catch (err) {
      log(`abort failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      await watch.stop()
    } catch {
      // the watch may already be stopped
    }
    try {
      await harness.close(ctx)
    } catch (err) {
      log(`close failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    socket?.destroy()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())

  connect()
  log(`pi host started for ${spec.cwd} (model ${spec.model}${spec.readOnly ? ', read-only' : ''})`)
}

main().catch((err) => {
  console.error(`pi-host failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
  process.exit(1)
})
