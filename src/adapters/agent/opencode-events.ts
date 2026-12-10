// The turn state of one opencode session, from its server's event stream. `applyEvent` is pure; `OcEventStream` runs the
// SSE connection of one serve (GET /api/event), re-syncs from GET /api/session/active after every (re)connect (the stream
// is volatile: events sent while it is down are lost), and reconnects with a backoff until stopped.

import { basicAuth, ocFetch, type OcEndpoint } from './opencode-http.ts'

export type OcActivityState = { sessionId: string; busy: boolean; lastActiveAt: number }

const TURN_START = new Set(['session.execution.started'])
const TURN_END = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.idle'])

export function initialActivity(sessionId: string, now: number): OcActivityState {
  return { sessionId, busy: false, lastActiveAt: now }
}

// One event applied to the state. Only events whose data.sessionID is this session count. A turn start sets busy, a turn end
// or session.idle clears it, and any other event of the session (steps, text, tools) is activity: it moves lastActiveAt.
export function applyEvent(state: OcActivityState, evt: unknown, now: number): OcActivityState {
  if (typeof evt !== 'object' || evt === null) return state
  const e = evt as { type?: unknown; data?: { sessionID?: unknown } }
  if (typeof e.type !== 'string' || e.data?.sessionID !== state.sessionId) return state
  if (TURN_START.has(e.type)) return { sessionId: state.sessionId, busy: true, lastActiveAt: now }
  if (TURN_END.has(e.type)) return { sessionId: state.sessionId, busy: false, lastActiveAt: now }
  return { ...state, lastActiveAt: now }
}

// The busy set of GET /api/session/active: a session is running when it has an entry; an absent one is idle.
export function busyFromActive(body: unknown, sessionId: string): boolean {
  const data = (body as { data?: unknown } | null)?.data
  if (typeof data !== 'object' || data === null) return false
  return Object.prototype.hasOwnProperty.call(data, sessionId)
}

// Parses a text/event-stream incrementally. `feed` takes any chunk (a line may be split across chunks, CRLF may be split)
// and returns the data payloads of the events it completed. Comment lines (heartbeats) and other fields are ignored.
export class SseParser {
  private buf = ''
  private data: string[] = []
  private hasData = false

  feed(chunk: string): string[] {
    this.buf += chunk
    const out: string[] = []
    for (;;) {
      const m = /\r\n|\r|\n/.exec(this.buf)
      // A lone CR at the very end may be the first half of a CRLF in the next chunk: wait for it.
      if (m === null || (m[0] === '\r' && m.index === this.buf.length - 1)) break
      const line = this.buf.slice(0, m.index)
      this.buf = this.buf.slice(m.index + m[0].length)
      const payload = this.line(line)
      if (payload !== null) out.push(payload)
    }
    return out
  }

  private line(line: string): string | null {
    if (line === '') {
      if (!this.hasData) return null
      const payload = this.data.join('\n')
      this.data = []
      this.hasData = false
      return payload
    }
    if (line.startsWith(':')) return null
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      this.data.push(value)
      this.hasData = true
    }
    return null
  }
}

export type OcEventStreamOptions = {
  endpoint: OcEndpoint
  sessionId: string
  fetchImpl?: typeof fetch
  now?: () => number
  minBackoffMs?: number
  maxBackoffMs?: number
  // Called with a failure's text (the password already removed) before the reconnect.
  onError?: (text: string) => void
}

export class OcEventStream {
  private readonly endpoint: OcEndpoint
  private readonly sessionId: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly minBackoff: number
  private readonly maxBackoff: number
  private readonly onError: (text: string) => void
  private state: OcActivityState | null = null
  private backoff: number
  private stopped = false
  // True from the first failed connect until a connect succeeds: a long outage warns once, not on every retry.
  private warned = false
  private controller: AbortController | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private wake: (() => void) | null = null
  private running: Promise<void> | null = null

  constructor(opts: OcEventStreamOptions) {
    this.endpoint = opts.endpoint
    this.sessionId = opts.sessionId
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.now = opts.now ?? Date.now
    this.minBackoff = opts.minBackoffMs ?? 1_000
    this.maxBackoff = opts.maxBackoffMs ?? 15_000
    this.onError = opts.onError ?? (() => {})
    this.backoff = this.minBackoff
  }

  // Starts the loop (once). The promise settles when the stream is stopped.
  start(): Promise<void> {
    if (this.running === null) this.running = this.loop()
    return this.running
  }

  // Stops the loop: aborts the open connection and cancels a pending reconnect.
  stop(): void {
    this.stopped = true
    this.controller?.abort()
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.wake?.()
    this.wake = null
  }

  // The turn state, or null until the first sync.
  snapshot(): { busy: boolean; lastActiveAt: number } | null {
    return this.state === null ? null : { busy: this.state.busy, lastActiveAt: this.state.lastActiveAt }
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.connectOnce()
      } catch (e) {
        if (this.stopped) return
        if (!this.warned) {
          this.warned = true
          this.onError(redactText(e, this.endpoint.password))
        }
      }
      if (this.stopped) return
      await this.pause(this.backoff)
      this.backoff = Math.min(this.backoff * 2, this.maxBackoff)
    }
  }

  // One connection: open the stream, re-sync busy from the server, then apply events until the stream ends (resolves) or
  // fails (throws). A successful sync resets the backoff.
  private async connectOnce(): Promise<void> {
    const ctl = new AbortController()
    this.controller = ctl
    try {
      const { port, password } = this.endpoint
      const res = await this.fetchImpl(`http://127.0.0.1:${port}/api/event`, {
        headers: { authorization: basicAuth(password), accept: 'text/event-stream' },
        signal: ctl.signal,
      })
      if (res.status < 200 || res.status >= 300 || res.body === null) throw new Error(`event stream: HTTP ${res.status}`)
      await this.resync()
      this.backoff = this.minBackoff
      this.warned = false
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      const parser = new SseParser()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        for (const payload of parser.feed(decoder.decode(value, { stream: true }))) this.apply(payload)
      }
    } finally {
      ctl.abort()
      if (this.controller === ctl) this.controller = null
    }
  }

  private async resync(): Promise<void> {
    const res = await ocFetch(this.endpoint, 'GET', '/api/session/active', undefined, this.fetchImpl)
    if (res.status < 200 || res.status >= 300) throw new Error(`session active: HTTP ${res.status}`)
    const now = this.now()
    const busy = busyFromActive(res.body, this.sessionId)
    const prev = this.state ?? initialActivity(this.sessionId, now)
    this.state = { sessionId: this.sessionId, busy, lastActiveAt: prev.lastActiveAt }
  }

  private apply(payload: string): void {
    let evt: unknown
    try {
      evt = JSON.parse(payload)
    } catch {
      return
    }
    const now = this.now()
    this.state = applyEvent(this.state ?? initialActivity(this.sessionId, now), evt, now)
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve
      this.timer = setTimeout(() => {
        this.timer = null
        this.wake = null
        resolve()
      }, ms)
      this.timer.unref?.()
    })
  }
}

function redactText(e: unknown, password: string): string {
  const text = e instanceof Error ? e.message : String(e)
  return password === '' ? text : text.split(password).join('[redacted]')
}
