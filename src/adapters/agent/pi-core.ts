// The pure parts of the pi engine host (pi-host.ts): the spec it is started with, the inbound header, the stolik tool
// handlers (given a send function, so tests run them without the router) and the busy differ. No pi-durable import here:
// this file loads and tests without the optional pi packages.
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ChClose, ChReply, Kind } from '../channel/protocol.ts'
import type { RtCloseResult, RtReplyResult } from '../channel/protocol.ts'
import { parseLevel, LEVEL_ERROR } from '../../brain/notify-level.ts'
import { readMessageTool } from '../channel/read-message.ts'

// What the pi host gets in STOLIK_PI_SPEC (JSON). See docs/plan-profiles.md "Stage 6 design".
export type PiSpec = {
  cwd: string
  stateFile: string
  model: string
  readOnly: boolean
  // True when the host reopens an existing state file to continue unfinished work (no new submit).
  resume: boolean
  pi: { baseUrl: string; contextWindow: number; maxTokens: number; apiKeyEnv: string | null }
  instructions: string
}

// Parses and validates the spec. Throws an Error naming the bad field.
export function parsePiSpec(raw: string | undefined): PiSpec {
  if (!raw) throw new Error('STOLIK_PI_SPEC is not set')
  let v: any
  try {
    v = JSON.parse(raw)
  } catch (e) {
    throw new Error(`STOLIK_PI_SPEC is not JSON: ${e instanceof Error ? e.message : String(e)}`)
  }
  const fail = (field: string): never => {
    throw new Error(`STOLIK_PI_SPEC.${field} is missing or invalid`)
  }
  if (!v || typeof v !== 'object') fail('(root)')
  if (typeof v.cwd !== 'string' || !isAbsolute(v.cwd)) fail('cwd')
  if (typeof v.stateFile !== 'string' || !v.stateFile) fail('stateFile')
  if (typeof v.model !== 'string' || !v.model) fail('model')
  if (typeof v.readOnly !== 'boolean') fail('readOnly')
  if (v.resume !== undefined && typeof v.resume !== 'boolean') fail('resume')
  if (typeof v.instructions !== 'string') fail('instructions')
  const p = v.pi
  if (!p || typeof p !== 'object') fail('pi')
  if (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl)) fail('pi.baseUrl')
  if (!Number.isInteger(p.contextWindow) || p.contextWindow <= 0) fail('pi.contextWindow')
  if (!Number.isInteger(p.maxTokens) || p.maxTokens <= 0) fail('pi.maxTokens')
  if (p.apiKeyEnv !== null && p.apiKeyEnv !== undefined && (typeof p.apiKeyEnv !== 'string' || !p.apiKeyEnv)) fail('pi.apiKeyEnv')
  return {
    cwd: v.cwd,
    stateFile: v.stateFile,
    model: v.model,
    readOnly: v.readOnly,
    resume: v.resume === true,
    pi: { baseUrl: p.baseUrl, contextWindow: p.contextWindow, maxTokens: p.maxTokens, apiKeyEnv: p.apiKeyEnv ?? null },
    instructions: v.instructions,
  }
}

// The API key sent to the model server: the value of the env var named by pi.apiKeyEnv, or "local" (no key needed).
// An apiKeyEnv whose variable is empty here (the host's environment, not the router's) is reported once on stderr by name.
export function resolveApiKey(spec: PiSpec, env: NodeJS.ProcessEnv, report: (line: string) => void = (l) => process.stderr.write(l + '\n')): string {
  if (spec.pi.apiKeyEnv === null) return 'local'
  const key = env[spec.pi.apiKeyEnv]
  if (!key) {
    report(`pi: the environment variable ${spec.pi.apiKeyEnv} is empty or unset in this host; the model server gets no API key`)
    return 'local'
  }
  return key
}

// The inbound header. Same text as opencode's OC_HEADER (src/adapters/agent/opencode.ts:33); a test keeps them equal.
export const PI_HEADER = "[stolik] Message from the owner's chat. Answer with the stolik reply tool.\n\n"

export function inboundText(content: string): string {
  return PI_HEADER + content
}

// The shape the host sends to the router for each busy change (protocol: { t: 'turn', busy, at }).
export type TurnMsg = { t: 'turn'; busy: boolean; at: number }

// The router connection as the tool handlers see it: send a message, get the router's answer.
export type Send = (msg: ChReply | ChClose) => Promise<RtReplyResult | RtCloseResult>

export type ToolResult = { output: Array<{ type: 'text'; text: string }>; isError?: boolean }

function result(text: string, isError = false): ToolResult {
  return isError ? { output: [{ type: 'text', text }], isError: true } : { output: [{ type: 'text', text }] }
}

const KINDS: readonly Kind[] = ['response', 'requested', 'proactive']

// reply: same contract and texts as the channel server's reply tool (src/adapters/channel/channel.ts).
export async function replyTool(args: Record<string, unknown>, send: Send): Promise<ToolResult> {
  const text = args.text
  if (typeof text !== 'string' || !text.trim()) return result('reply failed: text is required', true)
  const kind = args.kind ?? 'response'
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) {
    return result('reply failed: kind must be response, requested or proactive', true)
  }
  let level: ReturnType<typeof parseLevel> = 'default'
  if (args.level !== undefined) {
    level = parseLevel(args.level)
    if (level === null) return result(`reply failed: ${LEVEL_ERROR}`, true)
  }
  const reqId = randomBytes(8).toString('hex')
  const msg: ChReply = { t: 'reply', reqId, text, kind: kind as Kind, level: level ?? 'default' }
  const r = await send(msg)
  if (r.t !== 'reply_result') return result('reply failed: unexpected router answer', true)
  if (!r.ok) return result(`error: ${r.error ?? 'unknown error'}`, true)
  if (!r.delivered) return result('not sent: user is at the desk (proactive messages are only delivered when away)')
  return result('sent')
}

// close_session: ends this session on request. The host aborts the run when the router closes it.
export async function closeSessionTool(send: Send): Promise<ToolResult> {
  const reqId = randomBytes(8).toString('hex')
  const r = await send({ t: 'close', reqId })
  if (r.t !== 'close_result') return result('close_session failed: unexpected router answer', true)
  if (!r.ok) return result(`close_session failed: ${r.error ?? 'unknown error'}`, true)
  return result('Closing this session now. Its terminal closes a few seconds after this reply.')
}

// read_message: the same function the channel server uses (no router round trip).
export function readMessage(args: Record<string, unknown>): ToolResult {
  const r = readMessageTool(args)
  return r.isError ? result(r.text, true) : result(r.text)
}

// Busy differ: given the previous busy state (null before the first look) and the live doc's run state, returns the
// turn message to send, or null when nothing changed. busy = the live doc has a run (`live.run !== undefined`).
export function turnMessage(prev: boolean | null, live: { run?: unknown } | undefined, at: number): TurnMsg | null {
  const busy = live?.run !== undefined
  if (prev === busy) return null
  return { t: 'turn', busy, at }
}
