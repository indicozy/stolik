// The desk backend for the shared opencode service (`opencode serve --service`). One SSE stream (GET /api/event) carries
// every session; the attached sessions are the ones stolik talks to. The stream is read with parseSse and TurnTracker,
// and the turn facts go out as AgentEvents. A stream that ends or fails is retried with backoff, and the address and
// password are resolved again each time. The password never goes into a log, an error text or an argv.

import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { SessionKey } from '../../brain/sessions.ts'
import type { TranscriptMeta } from '../../brain/resume.ts'
import type { AgentBackend, AgentEvent, SocketConn, SocketHandler } from '../../ports.ts'
import { errMsg, warn } from '../../router/log.ts'
import { pidAlive } from '../platform/process.ts'
import type { StartupOutcome } from '../tmux.ts'
import { basicAuth, ocFetch, redact, type OcEndpoint } from './opencode-http.ts'
import { attachments } from './opencode.ts'
import { lastAssistantText } from './opencode-service-client.ts'
import { EVENT_TYPES, parseSse, TurnTracker, type TurnFact } from './opencode-events.ts'

// The reconnect delay: 1 s, doubling to 30 s. It starts again after a stream opens.
export const RETRY_MIN_MS = 1_000
export const RETRY_MAX_MS = 30_000

const ATTACHED_FILE = 'opencode-attached.json'

// A session the desk attached: its service id, folder and title.
export type Attached = { id: string; dir: string; title: string }

export type OpencodeServiceOptions = {
  // The folder of the attached-sessions file.
  stateDir: string
  // The service's address and password, read on every connect (null when the service is not running).
  resolve: () => Promise<OcEndpoint | null>
  // A chat message could not be delivered to a session: the router tells the owner.
  onDeliveryError: (key: SessionKey, reason: string) => void
  // A turn fact came for a session this desk did not attach.
  onUnattached: (sessionId: string) => void
  fetchImpl?: typeof fetch
  // Waits `ms` or until the signal aborts (default: a timer that the signal cancels).
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  // The owner is told the API changed (once per service version).
  onNotice?: (text: string) => void
}

// The events that end a turn (succeeded, failed, interrupted).
const END_TYPES = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'])

// The session key of a service session.
export function serviceKey(id: string): string {
  return `oc:${id}`
}

export class OpencodeServiceBackend implements AgentBackend {
  private readonly stateDir: string
  private readonly file: string
  private readonly resolve: () => Promise<OcEndpoint | null>
  private readonly onDeliveryError: (key: SessionKey, reason: string) => void
  private readonly onUnattached: (sessionId: string) => void
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly onNotice: (text: string) => void
  private readonly tracker = new TurnTracker()
  private emit: (e: AgentEvent) => void = () => {}
  // The attached sessions, by key.
  private attachedMap: Map<SessionKey, Attached>
  // When each attached session last ended (ms), for the catch-up after a reconnect.
  private lastEndAt = new Map<SessionKey, number>()
  // catchUpEnded: sessions whose end a catch-up emitted and whose live copy has not been seen; kept across reconnects.
  // startedSince: per stream.
  private catchUpEnded = new Set<SessionKey>()
  private startedSince = new Set<SessionKey>()
  // The service version last seen, and the versions already noticed.
  private version: string | null = null
  private noticed = new Set<string>()
  // The address of the open stream; null while no stream is up.
  private ep: OcEndpoint | null = null
  private controller: AbortController | null = null
  private loop: Promise<void> | null = null

  constructor(opts: OpencodeServiceOptions) {
    this.stateDir = opts.stateDir
    this.file = join(opts.stateDir, ATTACHED_FILE)
    this.resolve = opts.resolve
    this.onDeliveryError = opts.onDeliveryError
    this.onUnattached = opts.onUnattached
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.sleep = opts.sleep ?? sleepUntilAbort
    this.onNotice = opts.onNotice ?? (() => {})
    this.attachedMap = new Map(loadAttached(this.file).map((a) => [serviceKey(a.id), a]))
  }

  onEvent(fn: (e: AgentEvent) => void): void {
    this.emit = fn
  }

  // Starts the stream loop in the background; it runs until stop.
  async start(_handler: SocketHandler): Promise<void> {
    if (this.loop) return
    this.controller = new AbortController()
    this.loop = this.run(this.controller.signal)
  }

  async stop(): Promise<void> {
    this.controller?.abort()
    this.ep = null
    await this.loop
    this.loop = null
    this.controller = null
  }

  // Records a session as attached (in memory and in the attached file). Returns its key.
  attach(info: { id: string; dir: string; title: string }): SessionKey {
    const key = serviceKey(info.id)
    const next = new Map(this.attachedMap)
    next.set(key, { id: info.id, dir: info.dir, title: info.title })
    this.save(next)
    this.attachedMap = next
    if (!this.lastEndAt.has(key)) void this.baseline(key, info.id)
    return key
  }

  detach(key: SessionKey): void {
    const a = this.attachedMap.get(key)
    if (!a) return
    const next = new Map(this.attachedMap)
    next.delete(key)
    this.save(next)
    this.attachedMap = next
    // A later attach re-baselines from the idle time then.
    this.lastEndAt.delete(key)
    this.catchUpEnded.delete(key)
    this.startedSince.delete(key)
    this.tracker.forget(a.id)
  }

  // The attached sessions, with their keys.
  attached(): Array<Attached & { key: SessionKey }> {
    return [...this.attachedMap].map(([key, a]) => ({ key, ...a }))
  }

  // Attached, and the stream is up.
  isConnected(key: SessionKey): boolean {
    return this.attachedMap.has(key) && this.ep !== null
  }

  // Posts the message as a queued prompt to an attached session. True when the post is sent; a refused or failed post goes
  // to onDeliveryError. The prompt's inbox id (from the answer) marks it as this desk's, for the turn facts.
  sendToSession(key: SessionKey, content: string, meta: Record<string, string>): boolean {
    const info = this.attachedMap.get(key)
    const ep = this.ep
    if (!info || !ep) return false
    const files = attachments(meta)
    const body = { text: content, delivery: 'queue', ...(files.length > 0 ? { files } : {}) }
    const path = `/api/session/${encodeURIComponent(info.id)}/prompt`
    ocFetch(ep, 'POST', path, body, this.fetchImpl).then(
      (res) => {
        if (res.status < 200 || res.status >= 300) {
          if (res.status === 404 || res.status === 400) this.apiChanged()
          return this.fail(key, `HTTP ${res.status}`)
        }
        const inbox = res.body?.data?.id
        if (typeof inbox === 'string' && inbox !== '') this.tracker.markOwn(inbox)
      },
      (e: unknown) => this.fail(key, errMsg(e)),
    )
    return true
  }

  // Connects, reads and retries until the signal aborts.
  private async run(signal: AbortSignal): Promise<void> {
    let wait = RETRY_MIN_MS
    while (!signal.aborted) {
      let ep: OcEndpoint | null = null
      try {
        ep = await this.resolve()
      } catch {
        ep = null
      }
      if (ep) {
        try {
          const res = await this.fetchImpl(eventUrl(ep), {
            headers: { authorization: basicAuth(ep.password), accept: 'text/event-stream' },
            signal,
          })
          if (res.ok && res.body) {
            this.ep = ep
            wait = RETRY_MIN_MS
            // The catch-up runs before the stream is read. The server may still replay that same end live: handleFact drops it.
            this.startedSince.clear()
            await this.catchUp(ep, signal)
            await this.read(res.body, ep, signal)
          } else {
            if (res.status === 404 || res.status === 400) this.apiChanged()
            void res.body?.cancel().catch(() => {})
          }
        } catch (e) {
          if (!signal.aborted) warn(`opencode service stream: ${redact(errMsg(e), ep.password)}`, 'opencode-service')
        } finally {
          this.ep = null
        }
      }
      if (signal.aborted) return
      const delay = wait
      wait = Math.min(wait * 2, RETRY_MAX_MS)
      await this.sleep(delay, signal)
    }
  }

  // Reads the stream until it ends (or throws on abort or error).
  private async read(body: ReadableStream<Uint8Array>, ep: OcEndpoint, signal: AbortSignal): Promise<void> {
    const reader = body.getReader()
    const dec = new TextDecoder()
    let carry = ''
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) return
      const parsed = parseSse(dec.decode(value, { stream: true }), carry)
      carry = parsed.carry
      for (const e of parsed.events) {
        const sid = typeof e.data.sessionID === 'string' ? e.data.sessionID : ''
        if (sid && END_TYPES.has(e.type) && this.attachedMap.has(serviceKey(sid))) this.lastEndAt.set(serviceKey(sid), Date.now())
        for (const fact of this.tracker.feed(e)) {
          // One bad fact is logged and skipped; the rest of the chunk and the stream go on.
          try {
            await this.handleFact(fact, ep)
          } catch (err) {
            if (!signal.aborted) warn(`opencode service fact: ${redact(errMsg(err), ep.password)}`, 'opencode-service')
          }
        }
      }
    }
  }

  // After a reconnect: the service version, then each attached session.
  private async catchUp(ep: OcEndpoint, signal: AbortSignal): Promise<void> {
    const v = await this.serverVersion(ep)
    if (v !== null) this.noteVersion(v)
    for (const a of this.attached()) {
      if (signal.aborted) return
      try {
        await this.catchUpSession(ep, a)
      } catch {
        // A failed check is tried again on the next reconnect.
      }
    }
  }

  // A deleted session is closed. A turn that ended after lastEndAt, with the session not running, is emitted once.
  private async catchUpSession(ep: OcEndpoint, a: Attached & { key: SessionKey }): Promise<void> {
    const res = await ocFetch(ep, 'GET', sessionPath(a.id), undefined, this.fetchImpl)
    if (res.status === 404) {
      this.lastEndAt.delete(a.key)
      this.send({ type: 'session-closed', key: a.key })
      this.detach(a.key)
      return
    }
    if (res.status < 200 || res.status >= 300) return
    const idle = idleOf(res.body)
    const last = this.lastEndAt.get(a.key)
    if (last === undefined) {
      this.lastEndAt.set(a.key, idle)
      return
    }
    if (idle <= last) {
      // No newer end. A mark from an earlier connection stays only while the session is known to be idle: a turn that
      // runs now started while the stream was down, so its end is a new one.
      if (this.catchUpEnded.has(a.key)) {
        const active = await this.activeIds(ep)
        if (active === null || active.has(a.id)) this.catchUpEnded.delete(a.key)
      }
      return
    }
    const running = await this.activeIds(ep)
    if (running === null) return
    if (running.has(a.id)) this.catchUpEnded.delete(a.key)
    if (!running.has(a.id)) {
      const lastMessage = await lastAssistantText(ep, this.fetchImpl, a.id)
      this.catchUpEnded.add(a.key)
      this.send({
        type: 'turn-ended',
        key: a.key,
        stopHookActive: false,
        lastMessage,
        fromChat: this.tracker.ownHeld(a.id),
        keepPending: false,
      })
    }
    this.lastEndAt.set(a.key, idle)
  }

  // Sets a session's last end from its idle time, when the service can be reached at attach.
  private async baseline(key: SessionKey, id: string): Promise<void> {
    try {
      const ep = await this.resolve()
      if (!ep) return
      const res = await ocFetch(ep, 'GET', sessionPath(id), undefined, this.fetchImpl)
      if (res.status < 200 || res.status >= 300) return
      if (this.attachedMap.has(key) && !this.lastEndAt.has(key)) this.lastEndAt.set(key, idleOf(res.body))
    } catch {
      // Without a baseline the first reconnect sets it.
    }
  }

  // The ids of the sessions running now; null when the answer cannot be read.
  private async activeIds(ep: OcEndpoint): Promise<Set<string> | null> {
    try {
      const res = await ocFetch(ep, 'GET', '/api/session/active', undefined, this.fetchImpl)
      if (res.status < 200 || res.status >= 300) return null
      const data: unknown = res.body?.data
      if (Array.isArray(data)) {
        return new Set(data.flatMap((x) => {
          const id = idOf(x)
          return id ? [id] : []
        }))
      }
      if (data && typeof data === 'object') return new Set(Object.keys(data))
      return null
    } catch {
      return null
    }
  }

  // The service version from GET /api/info (top level, or under data); null when it is not there.
  private async serverVersion(ep: OcEndpoint): Promise<string | null> {
    try {
      const res = await ocFetch(ep, 'GET', '/api/info', undefined, this.fetchImpl)
      const v: unknown = res.body?.version ?? res.body?.data?.version
      return typeof v === 'string' && v !== '' ? v : null
    } catch {
      return null
    }
  }

  // A version other than the last seen one is an API change.
  private noteVersion(v: string): void {
    const prev = this.version
    this.version = v
    if (prev !== null && prev !== v) this.apiChanged()
  }

  // Tells the owner, once per version, that desk sessions may not work.
  private apiChanged(): void {
    const v = this.version ?? 'unknown'
    if (this.noticed.has(v)) return
    this.noticed.add(v)
    try {
      this.onNotice(`opencode API changed (version ${v}): desk sessions may not work`)
    } catch {
      // The notice failing must not fail the backend.
    }
  }

  // Turns a fact into an event. A session that is not attached is reported to onUnattached instead.
  private async handleFact(fact: TurnFact, ep: OcEndpoint): Promise<void> {
    const key = serviceKey(fact.sessionId)
    if (!this.attachedMap.has(key)) {
      this.onUnattached(fact.sessionId)
      return
    }
    switch (fact.kind) {
      case 'started':
        this.startedSince.add(key)
        this.send({ type: 'user-prompted', key })
        return
      case 'ended': {
        // The copy of an end the catch-up already emitted, with no start for it since the connect.
        if (this.catchUpEnded.delete(key) && !this.startedSince.has(key)) return
        const lastMessage = fact.text ?? (await lastAssistantText(ep, this.fetchImpl, fact.sessionId))
        this.send({ type: 'turn-ended', key, stopHookActive: false, lastMessage, fromChat: fact.own, keepPending: fact.ownQueued })
        return
      }
      case 'failed':
        this.send({ type: 'notification', key, notificationType: 'opencode_failed', message: fact.message || null })
        return
      default:
        return
    }
  }

  // Hands an event to the brain. A failing handler does not stop the stream.
  private send(e: AgentEvent): void {
    try {
      this.emit(e)
    } catch (err) {
      warn(`opencode service event: ${errMsg(err)}`, 'opencode-service')
    }
  }

  private fail(key: SessionKey, reason: string): void {
    try {
      this.onDeliveryError(key, reason)
    } catch {
      // The router's report failing must not fail the backend.
    }
  }

  // Writes the attached file: a temp file made 0600, then renamed over the target.
  private save(map: Map<SessionKey, Attached>): void {
    mkdirSync(this.stateDir, { recursive: true })
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`
    try {
      writeFileSync(tmp, JSON.stringify([...map.values()], null, 2), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.file)
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {
        // The temp file was never made.
      }
      throw e
    }
  }

  // The desk has no process of its own, so the neutral parts are empty.
  isInteractive(pid: number | null): boolean {
    return pid === null || pidAlive(pid)
  }

  sweep(): void {}

  attachSession(_key: SessionKey, _conn: SocketConn): void {}

  detachSession(_conn: SocketConn): SessionKey | null {
    return null
  }

  dropSession(_key: SessionKey): void {}

  answerPermission(): boolean {
    return false
  }

  respondToAsk(): void {}

  async startSession(): Promise<string> {
    throw new Error('not supported')
  }

  async watchStartup(): Promise<StartupOutcome> {
    return { kind: 'gone', pane: [] }
  }

  async paneTail(): Promise<string[]> {
    return []
  }

  async killSession(): Promise<void> {}

  async panePid(): Promise<number | null> {
    return null
  }

  liveSessionIds(): Map<string, number> {
    return new Map()
  }

  async listTranscripts(): Promise<TranscriptMeta[]> {
    return []
  }

  isTrusted(): boolean {
    return false
  }

  trustedFolders(): string[] {
    return []
  }
}

// The API path of one session.
function sessionPath(id: string): string {
  return `/api/session/${encodeURIComponent(id)}`
}

// The session's idle time (ms), under data or at top level; 0 when it is missing.
function idleOf(body: any): number {
  const v: unknown = body?.data?.time?.idle ?? body?.time?.idle
  return typeof v === 'number' ? v : 0
}

// A session id from a string or from an object with an id.
function idOf(x: unknown): string | null {
  if (typeof x === 'string') return x
  const id = x && typeof x === 'object' ? (x as { id?: unknown }).id : undefined
  return typeof id === 'string' ? id : null
}

// The event stream URL with every event type the tracker reads.
function eventUrl(ep: OcEndpoint): string {
  return `http://127.0.0.1:${ep.port}/api/event?${EVENT_TYPES.map((t) => `types=${t}`).join('&')}`
}

// The attached sessions of the file. A missing or bad file gives none.
function loadAttached(file: string): Attached[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(v)) return []
    return v
      .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string')
      .map((a) => ({ id: String(a.id), dir: typeof a.dir === 'string' ? a.dir : '', title: typeof a.title === 'string' ? a.title : '' }))
  } catch {
    return []
  }
}

// Waits `ms`, or returns as soon as the signal aborts.
function sleepUntilAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        resolve()
      },
      { once: true },
    )
  })
}
