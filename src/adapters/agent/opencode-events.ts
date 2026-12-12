// Reader and turn tracker for the opencode event stream (GET /api/event, one SSE stream for all sessions). parseSse
// reads the SSE framing; TurnTracker turns the session events into turn facts. Pure: no I/O, no timers.

// One stream event: the JSON in a `data:` line, with its `type` and `data` fields.
export type OcEvent = { type: string; data: Record<string, unknown> }

// What a turn did, as the desk sees it. `own` means the turn's prompt came from this desk (see markOwn).
export type TurnFact =
  | { kind: 'prompted'; sessionId: string; own: boolean }
  | { kind: 'started'; sessionId: string }
  | { kind: 'ended'; sessionId: string; text: string | null; own: boolean; ownQueued: boolean }
  | { kind: 'failed'; sessionId: string; message: string }
  | { kind: 'gone'; sessionId: string }

// The event types for the `types=` query (repeat it per type). Covers what the tracker reads, plus the
// permission and form events the desk answers.
export const EVENT_TYPES = [
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.execution.started',
  'session.text.ended',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.deleted',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
  'session.created',
]

// The own-id set keeps the newest ids only.
const OWN_CAP = 200

// Splits a chunk of SSE text into events. `carry` is the unfinished part from the last call (an event with no blank
// line yet, or a partial line). A blank line ends an event; `:` lines (heartbeats) and bad JSON are skipped.
export function parseSse(chunk: string, carry: string): { events: OcEvent[]; carry: string } {
  let raw = carry + chunk
  // A CR at the very end may be the first half of a CRLF: hold it for the next chunk.
  let tail = ''
  if (raw.endsWith('\r')) {
    raw = raw.slice(0, -1)
    tail = '\r'
  }
  const buf = raw.replace(/\r\n?/g, '\n')
  const events: OcEvent[] = []
  let data: string[] = []
  // Where the current event starts in buf; everything from here on is carried.
  let eventStart = 0
  let lineStart = 0
  let nl: number
  while ((nl = buf.indexOf('\n', lineStart)) >= 0) {
    const line = buf.slice(lineStart, nl)
    lineStart = nl + 1
    if (line === '') {
      const e = data.length > 0 ? decode(data.join('\n')) : null
      if (e) events.push(e)
      data = []
      eventStart = lineStart
    } else if (line === 'data' || line.startsWith('data:')) {
      const v = line.slice(5)
      data.push(v.startsWith(' ') ? v.slice(1) : v)
    }
  }
  return { events, carry: buf.slice(eventStart) + tail }
}

// One event's JSON, or null when it is not an object with a string `type`.
function decode(text: string): OcEvent | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!v || typeof v !== 'object') return null
  const { type, data } = v as { type?: unknown; data?: unknown }
  if (typeof type !== 'string') return null
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  return { type, data: obj }
}

// Per-turn state of one session. Dropped when its turn ends.
// consumed: the inbox ids this turn's start took from the queue (a prompt POST may answer after its start).
type SessionState = { text: string | null; own: boolean; consumed: Set<string> }

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export class TurnTracker {
  // Inbox ids this desk sent, oldest first.
  private ownIds = new Set<string>()
  // Enqueued inbox ids per session, not yet consumed by a start, delivery or cancel. Kept across turns.
  private pending = new Map<string, Set<string>>()
  private sessions = new Map<string, SessionState>()

  // Marks an inbox id (from POST /api/session/{id}/prompt) as this desk's prompt.
  markOwn(inboxId: string): void {
    this.ownIds.add(inboxId)
    // The stream may have seen this prompt start before its POST answered.
    for (const s of this.sessions.values()) if (s.consumed.has(inboxId)) s.own = true
    if (this.ownIds.size > OWN_CAP) {
      const oldest = this.ownIds.values().next().value
      if (oldest !== undefined) {
        this.ownIds.delete(oldest)
      }
    }
  }

  feed(e: OcEvent): TurnFact[] {
    const d = e.data
    const sid = str(d.sessionID)
    if (!sid) return []
    switch (e.type) {
      case 'session.inbox.enqueued': {
        const id = str(d.inboxID)
        if (id) this.pendingOf(sid).add(id)
        return [{ kind: 'prompted', sessionId: sid, own: this.ownIds.has(id) }]
      }
      case 'session.inbox.delivered': {
        const id = str(d.inboxID)
        this.pending.get(sid)?.delete(id)
        const s = this.state(sid)
        s.consumed.add(id)
        if (this.ownIds.has(id)) s.own = true
        return []
      }
      case 'session.inbox.cancelled': {
        this.pending.get(sid)?.delete(str(d.inboxID))
        return []
      }
      case 'session.execution.started': {
        const s = this.state(sid)
        s.text = null
        // Queue delivery starts with everything waiting, so all of this session's pending ids are consumed here.
        const waiting = this.pending.get(sid) ?? new Set<string>()
        for (const id of waiting) if (this.ownIds.has(id)) s.own = true
        for (const id of waiting) s.consumed.add(id)
        this.pending.delete(sid)
        return [{ kind: 'started', sessionId: sid }]
      }
      case 'session.text.ended': {
        if (typeof d.text === 'string') this.state(sid).text = d.text
        return []
      }
      case 'session.execution.succeeded': {
        const s = this.sessions.get(sid)
        const fact: TurnFact = {
          kind: 'ended',
          sessionId: sid,
          text: s?.text ?? null,
          own: s?.own ?? false,
          // Pending ids here were enqueued after this turn's started.
          ownQueued: [...(this.pending.get(sid) ?? [])].some((id) => this.ownIds.has(id)),
        }
        this.sessions.delete(sid)
        return [fact]
      }
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        const err = d.error
        const message =
          e.type === 'session.execution.interrupted'
            ? 'interrupted'
            : err && typeof err === 'object'
              ? str((err as { message?: unknown }).message)
              : ''
        this.sessions.delete(sid)
        return [{ kind: 'failed', sessionId: sid, message }]
      }
      case 'session.deleted': {
        this.sessions.delete(sid)
        this.pending.delete(sid)
        return [{ kind: 'gone', sessionId: sid }]
      }
      default:
        return []
    }
  }

  // Drops a session's turn and queue state, e.g. when it is detached.
  forget(sid: string): void {
    this.sessions.delete(sid)
    this.pending.delete(sid)
  }

  // True when a prompt from this desk is still queued for the session.
  ownHeld(sid: string): boolean {
    return [...(this.pending.get(sid) ?? [])].some((id) => this.ownIds.has(id))
  }

  private pendingOf(sid: string): Set<string> {
    let p = this.pending.get(sid)
    if (!p) {
      p = new Set()
      this.pending.set(sid, p)
    }
    return p
  }

  private state(sid: string): SessionState {
    let s = this.sessions.get(sid)
    if (!s) {
      s = { text: null, own: false, consumed: new Set() }
      this.sessions.set(sid, s)
    }
    return s
  }
}
