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
  'session.execution.started',
  'session.text.ended',
  'session.execution.succeeded',
  'session.execution.failed',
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
type SessionState = { text: string | null; own: boolean }

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

export class TurnTracker {
  // Inbox ids this desk sent, oldest first.
  private ownIds = new Set<string>()
  // Own inbox ids that are enqueued and not delivered yet, with their session. Kept across turns.
  private queued = new Map<string, string>()
  private sessions = new Map<string, SessionState>()

  // Marks an inbox id (from POST /api/session/{id}/prompt) as this desk's prompt.
  markOwn(inboxId: string): void {
    this.ownIds.add(inboxId)
    if (this.ownIds.size > OWN_CAP) {
      const oldest = this.ownIds.values().next().value
      if (oldest !== undefined) {
        this.ownIds.delete(oldest)
        this.queued.delete(oldest)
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
        const own = this.ownIds.has(id)
        if (own) this.queued.set(id, sid)
        return [{ kind: 'prompted', sessionId: sid, own }]
      }
      case 'session.inbox.delivered': {
        const id = str(d.inboxID)
        if (this.ownIds.has(id)) {
          this.queued.delete(id)
          this.state(sid).own = true
        }
        return []
      }
      case 'session.execution.started': {
        this.state(sid).text = null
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
          ownQueued: [...this.queued.values()].includes(sid),
        }
        this.sessions.delete(sid)
        return [fact]
      }
      case 'session.execution.failed': {
        const err = d.error
        const message = err && typeof err === 'object' ? str((err as { message?: unknown }).message) : ''
        this.sessions.delete(sid)
        return [{ kind: 'failed', sessionId: sid, message }]
      }
      case 'session.deleted': {
        this.sessions.delete(sid)
        for (const [id, s] of this.queued) if (s === sid) this.queued.delete(id)
        return [{ kind: 'gone', sessionId: sid }]
      }
      default:
        return []
    }
  }

  private state(sid: string): SessionState {
    let s = this.sessions.get(sid)
    if (!s) {
      s = { text: null, own: false }
      this.sessions.set(sid, s)
    }
    return s
  }
}
