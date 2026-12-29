// The outbox (config outbox): an answer is written to the message store (messages.db) with all its parts, and sent from
// there. "memory": not used, answers go out as before (send.ts). "shadow": the old path sends, and the row and its parts
// are written beside it and settled from its result. "durable": the row is written first and the pump sends it part by
// part, so a router that dies in the middle sends the rest at its next start: a part that was through is not sent again,
// and the one part that was on its way goes out with the note of a possible repeat.
import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import { ASK_EXPIRE_MS } from '../brain/inbox.ts'
import { labelOf } from '../brain/sessions.ts'
import { MARK_ROOM, REPEAT_NOTE, wireText } from '../brain/outbox-label.ts'
import { ChatError, chatErrorOf, type ChunkHooks, type MessageId, type SendTarget } from '../brain/chat-types.ts'
import type { MessagesStore, NewOutbox, OutboxPart, OutboxRow, SessionRef } from '../brain/messages-types.ts'
import { DEFAULT_LEVEL, type NotifyLevel } from '../brain/notify-level.ts'
import { QUEUED_TEXT, type Kind } from '../adapters/channel/protocol.ts'
export { QUEUED_TEXT }
import type { Router } from './core.ts'
import { crashPoint } from './crashpoint.ts'
import { errMsg } from './log.ts'
import { DUPLICATE_WINDOW_MS, outboundKeys, type OutboundSource, type OutboxView } from './outbound.ts'
import { sessionRef } from './outcome.ts'
import { FileRefused, SESSION_BACKEND, logOutgoing, mentionedImages, quotedMessage, readCheckedFile, recordMsg, scheduleSave } from './send.ts'
import { formatForSession, isImagePath, markSent, pushHistory, textLimit, type Rows, type Session, type SessionFormat, type SessionKey } from './state.ts'
import { inTopic, outKindFor, sendTarget } from './topics.ts'
import { noteAnswer } from './handlers/status-button.ts'

export type OutboxMode = 'memory' | 'shadow' | 'durable'
export type { NewOutbox }

// A row older than this at start is not sent by itself: the owner is asked first.
export const OUTBOX_STALE_MS = 30 * 60_000

// The waits between the tries of a row: 2 s, 5 s, 15 s, 30 s, then every 60 s. After OUTBOX_GIVE_UP_MS the row fails.
export const OUTBOX_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
export const OUTBOX_GIVE_UP_MS = 30 * 60_000
// How long a `reply` waits for its row before the session is told that it is queued.
export const REPLY_WAIT_MS = 20_000
// The session is told QUEUED_TEXT then (the channel shows it as the result of `reply`; tg-notify prints it).
// An answer that goes out later than this says by how much.
const DELAY_NOTE_MS = 2 * 60_000
// Strict file rules: how long after a start a file row waits for its session to register again, and how often it looks.
export const SESSION_WAIT_MS = 60_000
const SESSION_RETRY_MS = 5_000
// A failed row nobody was told about is still told after a restart, when it failed in the last day.
const UNASKED_KEEP_MS = 24 * 60 * 60_000

export type SendResult = { state: 'sent' | 'queued' | 'failed'; messageIds: MessageId[]; joined: boolean; outboxId: number; error?: string }

// What the router that wrote a row still knows of it: the session object, the kind and the text as the session gave it.
// A row found at start has none of it, and is sent from what the store kept.
type Live = { s: Session; kind: Kind; text: string }

type State = {
  // The work left by a router that died is looked at once, before anything is sent (see recover).
  recovered: boolean
  resumed: boolean
  // One lane per conversation: its rows go out one after another, oldest first.
  lanes: Map<string, Promise<void>>
  // Rows the pump leaves alone: too old at start (the owner is asked), or left open by a send that could not be recorded.
  held: Set<number>
  // The rows the router before left open that are young enough to send. They wait for the chat to connect (resumeAtStart),
  // and the rows behind them in their conversation wait with them.
  before: Set<number>
  // The held rows that are too old to send unasked: the owner gets Send / Drop for each.
  stale: Set<number>
  // Rows whose notice to the owner could not be shown yet.
  unasked: Set<number>
  // The file parts (row:seq) whose line of a possible repeat went out.
  saidRepeat: Set<string>
  // Rows whose notice is on its way now, how often the notice of a row failed, and the rows it was given up for.
  asking: Set<number>
  noticeTries: Map<number, number>
  gaveUp: Set<number>
  // The answers a start with the outbox off found open and ended; the owner is told the number once (resumeAtStart).
  left: number
  // Rows whose caller was told `queued`: what the caller would have done with the result is done when they are through.
  told: Set<number>
  // When this router looked at the rows of before (recover).
  startedAt: number
  // The timer of the next try, and whether the router is stopping (nothing more is tried then).
  timer: unknown
  stopping: boolean
  live: Map<number, Live>
  waiters: Map<number, Array<() => void>>
  // Why a row of this router failed, for the caller that waits for it (the store keeps the error of a part on its way only).
  errors: Map<number, string>
}

const states = new WeakMap<Router, State>()

function stateOf(router: Router): State {
  let st = states.get(router)
  if (!st) {
    st = { recovered: false, resumed: false, lanes: new Map(), held: new Set(), before: new Set(), stale: new Set(), unasked: new Set(), told: new Set(), saidRepeat: new Set(), asking: new Set(), noticeTries: new Map(), gaveUp: new Set(), left: 0, startedAt: 0, timer: null, stopping: false, live: new Map(), waiters: new Map(), errors: new Map() }
    states.set(router, st)
  }
  return st
}

// The message store of the router. The modes that use it are only set with a store (core.ts).
function storeOf(router: Router): MessagesStore {
  const store = router.intake?.messages
  if (!store) throw new Error('the outbox needs the message store')
  return store
}

// The labels a body of this session may start with: `name-id` and the bare name.
function headsOf(session: Pick<SessionRef, 'name' | 'backendSessionId'> | null): string[] {
  return session === null ? [] : [labelOf(session), session.name]
}

// True when the chat certainly did not take the message: the connection was refused, the name was not found, or the
// chat answered with an error (a 429, a 5xx, also a 4xx: an answer of any kind means this request made no message).
// False when nothing is known (a timeout, a connection that broke after the request went out): the part is `unknown`.
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])
export function isCertainlyNotSent(e: unknown): boolean {
  if (e instanceof FileRefused) return true
  const ce = chatErrorOf(e)
  if (ce) {
    if (ce.status !== undefined || ce.kind === 'rate-limited') return true
    return causeCodes(ce).some((c) => NOT_CONNECTED.has(c))
  }
  const reason = e !== null && typeof e === 'object' && 'reason' in e ? (e as { reason: unknown }).reason : e
  if (reason instanceof ChatError) return isCertainlyNotSent(reason)
  if (causeCodes(reason).some((c) => NOT_CONNECTED.has(c))) return true
  // The queue's own refusals: the send was never tried.
  return reason instanceof Error && /^not sent: |outbound queue is shutting down/.test(reason.message)
}

// The Node error codes along the chain of causes of an error. grammY keeps the failed fetch in `error`, not in `cause`.
function causeCodes(e: unknown): string[] {
  const out: string[] = []
  let at: unknown = e
  for (let i = 0; i < 8 && at !== null && typeof at === 'object'; i++) {
    const o = at as { code?: unknown; cause?: unknown; error?: unknown }
    if (typeof o.code === 'string') out.push(o.code)
    at = o.cause ?? o.error
  }
  return out
}

// ---------- the duplicate check ----------

// A row counts as an answer of its turn while it is open, and after that when a part of it went out.
function countsAsSent(r: OutboxRow): boolean {
  return r.settledAt === null || r.parts.some((p) => p.state === 'sent')
}

function viewOf(router: Router, key: string): OutboxView {
  const rows = (turn: number): OutboxRow[] => {
    try {
      return storeOf(router).outboxOfTurn(key, turn)
    } catch (e) {
      router.logger.log(`outbox read failed: ${errMsg(e)}`)
      return []
    }
  }
  return {
    replied: (turn) => rows(turn).some((r) => (r.source === 'reply' || r.source === 'notify') && countsAsSent(r)),
    hasBody: (turn, bodyKey, source) => rows(turn).some((r) => r.bodyKey === bodyKey && r.source === source && countsAsSent(r)),
  }
}

const attached = new WeakSet<Session>()

// Ties a session's ledger to the outbox, once per session (called where the ledger is attached, send.ts). The turn number
// goes on from where the router before left it. With "durable" the ledger asks the outbox what was sent this turn, and
// the old ledger rows are only read, for a message sent just before the change to "durable".
export function attachOutbox(router: Router, s: Session): { readSince?: number } {
  if (router.outbox === 'memory') return {}
  if (!attached.has(s)) {
    attached.add(s)
    const key = String(s.key)
    try {
      // The turn the session had reached: the one the last router wrote, or that of its last row when none was written.
      s.outbound.seedTurn(Math.max(storeOf(router).outboxLastTurn(key), storeOf(router).outboxTurn(key)))
    } catch (e) {
      router.logger.log(`outbox read failed: ${errMsg(e)}`)
    }
    // Every new turn is written down, so a router that starts in the middle of it knows it is not the turn before.
    s.outbound.onTurn((turn) => {
      try {
        storeOf(router).setOutboxTurn(key, turn, router.clock.now())
      } catch (e) {
        router.logger.log(`outbox: the turn of ${s.name} was not written: ${errMsg(e)}`)
      }
    })
    if (router.outbox === 'durable') s.outbound.useOutbox(viewOf(router, String(s.key)))
  }
  return router.outbox === 'durable' ? { readSince: router.clock.now() - DUPLICATE_WINDOW_MS } : {}
}

// The row of this turn the message joins: the same key from the same session, open, or sent under 120 s ago.
function joinable(store: MessagesStore, msg: NewOutbox, now: number): OutboxRow | null {
  if (msg.session?.key == null || msg.turn === null) return null
  const rows = store.outboxOfTurn(msg.session.key, msg.turn).filter((r) => r.idemKey === msg.idemKey)
  return rows.filter((r) => r.settledAt === null || (r.state === 'sent' && r.settledAt > now - DUPLICATE_WINDOW_MS)).at(-1) ?? null
}

// A message that failed part-way and is sent again makes a new row. This is the failed row whose progress the new row
// takes over when it is written (MessagesStore.enqueue carryFrom): the parts that were through are not sent again, and
// the part that may have arrived goes out with the repeat note and the id it had.
function failedBefore(store: MessagesStore, msg: NewOutbox): number | undefined {
  if (msg.session?.key == null || msg.turn === null) return undefined
  return store.outboxOfTurn(msg.session.key, msg.turn).filter((r) => r.idemKey === msg.idemKey && r.state === 'failed').at(-1)?.id
}

// ---------- what a sent part leaves behind ----------

// The live session a row belongs to, when it is registered.
function sessionOfRow(router: Router, row: OutboxRow): Session | null {
  const key = row.session?.key
  return key == null ? null : (router.registry.get(key as SessionKey) ?? null)
}

// The kind the chat log names for a row found at start. A row of before the column existed has none: it is guessed
// from the source.
function kindOfRow(row: OutboxRow): Kind {
  return row.kind ?? (row.source === 'notify' ? 'requested' : 'response')
}

// The message map, the chat log and the audit line of one part that went out, as the old path writes them. The log and
// the audit get the body: the visible id is not part of the text.
function noteSent(router: Router, row: OutboxRow, p: OutboxPart, id: MessageId, to: SendTarget, live: Live | undefined): void {
  if (row.klass !== 'answer') {
    // A notice is logged as the direct send logs it (send.ts sayChecked).
    logOutgoing(router, { kind: 'notice', text: p.body ?? '', tg_message_id: id })
    return
  }
  const s = live?.s ?? sessionOfRow(router, row)
  const name = s?.name ?? row.session?.name ?? ''
  const kind = live?.kind ?? kindOfRow(row)
  const thread = to.thread ?? null
  if (s) recordMsg(router, s, id, thread)
  else if (row.session?.key != null) {
    // The session has not registered again yet: the map still learns whose message this is, so a reply to it finds its way.
    router.msgMap.record(id, { key: row.session.key as SessionKey, name, cwd: row.session.cwd, ...(thread !== null ? { thread } : {}) })
    scheduleSave(router)
  }
  const text = p.kind === 'text' ? (p.body ?? '') : ''
  logOutgoing(router, {
    kind,
    text,
    attachments: p.kind === 'text' ? [] : [p.path ?? ''],
    target: { type: 'session', name },
    tg_message_id: id,
    topic_id: thread,
    backend: SESSION_BACKEND,
  })
  router.audit.event({ event: 'outbound', kind, session: name, length: text.length, files: p.kind === 'text' ? 0 : 1, message_id: id })
  // The first part quoted the owner's message: that message has its answer now.
  if (p.seq === 0 && row.replyTo !== null && s?.pendingTg && s.pendingTg.messageId === row.replyTo) s.pendingTg.replied = true
}

// ---------- the pump ----------

// Every open row the pump may send, oldest first: also those that wait for their next try.
function openRows(router: Router, st: State): OutboxRow[] {
  return storeOf(router).outboxOpen(Number.MAX_SAFE_INTEGER).filter((r) => !st.held.has(r.id))
}

// Once per router, before the first send: a part the router before left in `sending` has no known result, and the rows
// it left open are sorted. Only a row that 'durable' wrote is ever sent; of those, a young one goes on when the chat is
// connected and one over 30 minutes old waits for the owner.
function recover(router: Router, st: State): void {
  if (st.recovered) return
  st.recovered = true
  st.startedAt = router.clock.now()
  try {
    const now = st.startedAt
    const n = storeOf(router).markUnknownAfterCrash(now)
    if (n > 0) router.logger.log(`outbox: ${n} part(s) were on their way when the router stopped; they go out again as possible repeats`)
    for (const r of storeOf(router).outboxOpen(Number.MAX_SAFE_INTEGER)) {
      if (r.writer !== 'durable') st.held.add(r.id)
      else if (now - r.createdAt > OUTBOX_STALE_MS && r.klass !== 'answer') {
        // A notice that old says nothing true any more, and the owner is not asked about a notice.
        storeOf(router).outboxSettle(r.id, 'dropped', now)
        router.logger.log(`outbox: a notice of before the restart was too old to send and is dropped (row ${r.id})`)
      } else if (now - r.createdAt > OUTBOX_STALE_MS) {
        st.held.add(r.id)
        st.stale.add(r.id)
      } else st.before.add(r.id)
    }
  } catch (e) {
    router.logger.log(`outbox recovery failed: ${errMsg(e)}`)
  }
}

// At the start of the router, in every mode that has a store: the open rows a shadow writer left are ended. The old path
// sent them or reported them, so no start may send them.
export function startOutbox(router: Router): void {
  const store = router.intake?.messages
  if (!store) return
  try {
    const n = store.endShadowRows(router.clock.now())
    if (n > 0) router.logger.log(`outbox: ${n} shadow row(s) of before the restart were ended`)
  } catch (e) {
    router.logger.log(`outbox: shadow rows not ended: ${errMsg(e)}`)
  }
  if (router.outbox === 'durable') return
  // The outbox was "durable" before and is not now: nothing sends its open rows any more. They are ended, and the owner
  // is told how many answers that were (resumeAtStart, when the chat is there).
  try {
    const now = router.clock.now()
    const st = stateOf(router)
    for (const r of store.outboxOpen(Number.MAX_SAFE_INTEGER)) {
      if (r.writer !== 'durable') continue
      store.outboxSettle(r.id, 'dropped', now)
      if (r.klass === 'answer') st.left++
    }
    if (st.left > 0) router.logger.log(`outbox: ${st.left} answer(s) of before the restart were not sent and are ended: the outbox is off`)
  } catch (e) {
    router.logger.log(`outbox: open rows not ended: ${errMsg(e)}`)
  }
}

const EXPIRED_TEXT = 'Not sent: nobody chose within 24 hours.'

// A question nobody answered within 24 hours ends (handlers/timers.ts sweep, in every mode): the buttons go, and a row
// that still waited for the answer is dropped.
export function expireOutbox(router: Router, now: number): void {
  const store = router.intake?.messages
  if (!store) return
  let live: ReturnType<MessagesStore['liveButtons']>
  try {
    live = store.liveButtons('outbox').filter((b) => b.expiresAt <= now)
  } catch (e) {
    router.logger.log(`outbox buttons not read for expiry: ${errMsg(e)}`)
    return
  }
  const st = stateOf(router)
  for (const b of live) {
    try {
      store.voidButton(b.id, now)
      const row = b.outboxId === null ? null : store.outboxGet(b.outboxId)
      if (row && row.settledAt === null && row.writer === 'durable' && st.held.has(row.id)) store.outboxSettle(row.id, 'dropped', now)
      if (row) st.stale.delete(row.id)
      const text = (b.payload as { text?: string } | null)?.text ?? ''
      if (b.messageId !== null) void router.chat.editRows(b.messageId, `${text}\n\n${EXPIRED_TEXT}`, []).catch(() => {})
    } catch (e) {
      router.logger.log(`outbox button ${b.id} not ended: ${errMsg(e)}`)
    }
  }
}

// At a clean stop: nothing more is tried, and what is open stays open for the next start.
export function stopOutbox(router: Router): void {
  const st = states.get(router)
  if (!st) return
  st.stopping = true
  if (st.timer !== null) router.clock.clearTimer(st.timer)
  st.timer = null
}

// Rows of one conversation stay in order: the owner's private chat (every send, while no group is bound), or a topic of
// the group.
function conversationOf(router: Router, row: OutboxRow): string {
  return row.target.dm === true || router.groupId === null ? 'dm' : `home|${row.target.thread ?? ''}`
}

// Sends the open rows, oldest first. One lane per conversation runs at a time; a call while lanes run starts the lanes
// that are missing and waits for all of them. Afterwards a timer is set for the row that waits the shortest.
export async function pump(router: Router): Promise<void> {
  if (router.outbox !== 'durable') return
  const st = stateOf(router)
  if (st.stopping) return
  recover(router, st)
  let rows: OutboxRow[]
  try {
    rows = openRows(router, st)
  } catch (e) {
    router.logger.log(`outbox read failed: ${errMsg(e)}`)
    return
  }
  for (const key of new Set(rows.map((r) => conversationOf(router, r)))) {
    if (!st.lanes.has(key)) st.lanes.set(key, runLane(router, st, key))
  }
  await Promise.all([...st.lanes.values()])
  arm(router, st)
}

// The timer for the next try: the earliest time a waiting row may go on. Nothing else wakes such a row.
function arm(router: Router, st: State): void {
  if (st.timer !== null) router.clock.clearTimer(st.timer)
  st.timer = null
  if (st.stopping) return
  let next: number | null = null
  try {
    for (const r of openRows(router, st)) {
      if (st.before.has(r.id) && !st.resumed) continue
      if (r.nextTryAt !== null && (next === null || r.nextTryAt < next)) next = r.nextTryAt
    }
  } catch {
    next = null
  }
  // Notices of failed rows that could not be shown yet are tried again with the rows.
  if (st.unasked.size > 0) next = Math.min(next ?? Number.MAX_SAFE_INTEGER, router.clock.now() + NOTICE_RETRY_MS)
  if (next === null) return
  st.timer = router.clock.setTimer(() => {
    st.timer = null
    void askPending(router, st).then(() => pump(router))
  }, Math.max(0, next - router.clock.now()))
}

// The lane takes itself out of the list in the same step in which it finds nothing left to do (the `finally` runs with
// the `return`, before anything else can): a row written right after is then seen by a pump that starts a new lane, not
// skipped for a lane that is already over.
async function runLane(router: Router, st: State, key: string): Promise<void> {
  try {
    // Not in the caller's step: the lane must be in the list (pump) before it can take itself out again.
    await Promise.resolve()
    for (;;) {
      const row = nextOfLane(router, st, key)
      if (!row) return
      if (await sendOne(router, st, row)) return
    }
  } finally {
    st.lanes.delete(key)
  }
}

// The row the lane sends now, if any.
function nextOfLane(router: Router, st: State, key: string): OutboxRow | null {
  if (st.stopping) return null
  let row: OutboxRow | undefined
  try {
    row = openRows(router, st).find((r) => conversationOf(router, r) === key)
  } catch (e) {
    router.logger.log(`outbox read failed: ${errMsg(e)}`)
  }
  // A row of before waits for the chat; a row that waits for its next try holds back the rows behind it in this
  // conversation, and only those.
  if (!row || (st.before.has(row.id) && !st.resumed)) return null
  if (row.nextTryAt !== null && row.nextTryAt > router.clock.now()) return null
  return row
}

// One try of a row and what follows from its end. True when the row waits for its next try: the lane ends there.
async function sendOne(router: Router, st: State, row: OutboxRow): Promise<boolean> {
  const end = await sendRow(router, st, row)
  if (end === 'waits') return true
  if (end === 'open') {
    // Sent or failed with no record of it. It is left alone, so the lane cannot spin on it.
    st.held.add(row.id)
    router.logger.log(`outbox: row ${row.id} is still open after its send; it is left for the next start`)
  }
  const live = st.live.get(row.id)
  st.live.delete(row.id)
  if (end === 'sent' && live) {
    markSent(live.s, live.kind, router.clock.now())
    // The caller was told `queued` and is gone: the status button moves to this answer here.
    if (st.told.delete(row.id) && live.kind === 'response') noteAnswer(router, live.s, resultOf(st, storeOf(router), row.id, false).messageIds)
  }
  if (end === 'failed') void askFailed(router, st, row.id)
  wake(st, row.id)
  return false
}

function wake(st: State, id: number): void {
  const list = st.waiters.get(id)
  st.waiters.delete(id)
  for (const fn of list ?? []) fn()
}

// A refusal no later try can fix: a file that failed its check, or an answer of the chat in the 4xx range that is not a
// rate limit (after the two fallbacks of the send itself: plain text, another topic).
function isFinal(e: unknown): boolean {
  if (e instanceof FileRefused) return true
  const status = chatErrorOf(e)?.status
  return status !== undefined && status >= 400 && status < 500 && status !== 429
}

// The session of a file row is not registered yet and the start is under a minute ago: the row waits for it.
class SessionNotBack extends Error {}

// One try of one row: its unsent parts in order. Text parts that follow each other go out as one chunk group. A part that
// fails ends the try: the row waits for its next try (2 s, 5 s, 15 s, 30 s, then every 60 s; a 429 as long as the chat
// says), or fails for good on a final refusal and after 30 minutes. An optional part that fails is skipped.
async function sendRow(router: Router, st: State, row: OutboxRow): Promise<'sent' | 'failed' | 'waits' | 'open'> {
  const store = storeOf(router)
  const live = st.live.get(row.id)
  const s = live?.s ?? sessionOfRow(router, row)
  const heads = headsOf(row.session)
  const now = (): number => router.clock.now()
  let to: SendTarget = row.target
  // An answer that goes out more than two minutes late says so.
  const late = now() - row.createdAt
  const delayed = late > DELAY_NOTE_MS ? Math.floor(late / 60_000) : null
  // The parts on their way and the parts through, by seq: a second try in a new topic sends only what is left.
  const flying = new Set<number>()
  const through = new Map<number, MessageId>()

  const start = (p: OutboxPart): void => {
    if (flying.has(p.seq) || through.has(p.seq)) return
    flying.add(p.seq)
    store.partStart(row.id, p.seq, now())
    crashPoint('outbox:part-before-send')
  }
  const done = (p: OutboxPart, id: MessageId): void => {
    through.set(p.seq, id)
    flying.delete(p.seq)
    crashPoint('outbox:part-after-send')
    store.partDone(row.id, p.seq, id, now())
    crashPoint('outbox:after-part-record')
  }
  // In a topic that is gone the send is made again in the folder's new topic, as the old path does (inTopic).
  const within = async <T>(fn: (t: SendTarget) => Promise<T>): Promise<T> => {
    if (!s) return fn(to)
    const r = await inTopic(router, s, to, fn)
    to = r.to
    return r.value
  }
  // The record of a part that went out. A store that fails here must not lose the message map and the log.
  const record = (p: OutboxPart, id: MessageId): void => {
    try {
      done(p, id)
    } catch (e) {
      router.logger.log(`outbox: part ${p.seq} of row ${row.id} went out and was not recorded: ${errMsg(e)}`)
    }
    try {
      noteSent(router, row, p, id, to, live)
    } catch (e) {
      router.logger.log(`outbox: notes of part ${p.seq} of row ${row.id} failed: ${errMsg(e)}`)
    }
  }

  try {
    let i = 0
    while (i < row.parts.length) {
      const p = row.parts[i]
      if (p.state === 'sent' || p.state === 'skipped') {
        i++
        continue
      }
      if (p.kind === 'text') {
        let end = i
        while (end < row.parts.length && row.parts[end].kind === 'text' && row.parts[end].state !== 'sent' && row.parts[end].state !== 'skipped') end++
        const group = row.parts.slice(i, end)
        await within(async (t) => {
          const left = group.filter((g) => !through.has(g.seq))
          if (left.length === 0) return
          const hooks: ChunkHooks = { onChunkStart: (n) => start(left[n]), onChunkSent: (n, id) => record(left[n], id) }
          await router.chat.sendChunks(
            left.map((g) => wireText(g.body ?? '', heads, g.mark, g.mayRepeat, delayed)),
            {
              ...t,
              ...(left[0].seq === 0 && row.replyTo !== null ? { replyTo: row.replyTo } : {}),
              ...(row.format === 'markdown' ? { format: 'markdown' as const } : {}),
              level: row.level,
              // The chat's queue must not try again by itself: a try with no result has to come back here, to be marked.
              noRetry: true,
              ...hooks,
            },
          )
        })
        // The whole text is through: the session's history gets it once, as the session wrote it.
        if (live && end === row.parts.filter((x) => x.kind === 'text').length) pushHistory(live.s, 'agent', live.text, router.secrets)
        i = end
      } else {
        // The chat port loads the bytes right before each try (ChatPort.sendFile load): after the wait in its rate
        // queue. They are read through one descriptor and checked on it, with the session as it is registered at that
        // moment, and held for that try only.
        const load = (): { data: Uint8Array; name: string } => {
          const cur = sessionOfRow(router, row)
          // Strict mode judges a file by its session's folder. Right after a start the session may not be back yet: the
          // row waits for it, up to a minute, and the rules are not widened meanwhile.
          if (cur === null && router.outboundFiles === 'strict' && st.before.has(row.id) && now() - st.startedAt < SESSION_WAIT_MS) throw new SessionNotBack('the session is not registered yet')
          return readCheckedFile(router, cur, p.path ?? '')
        }
        try {
          const id = await within(async (t) => {
            // An earlier upload of this file ended with no result: it may be in the chat already. The port has no caption
            // to say so on the file itself, so a short line goes before it: once, however often the upload is tried after it.
            const saidKey = `${row.id}:${p.seq}`
            if (p.mayRepeat && !st.saidRepeat.has(saidKey)) {
              const line = `${heads[0] ? `[${heads[0]}] ` : ''}${REPEAT_NOTE} ${basename(p.path ?? '')} may arrive twice: its first upload ended with no result.`
              const lineId = await router.chat.sendText(line, { ...t, level: 'silent', noRetry: true })
              st.saidRepeat.add(saidKey)
              logOutgoing(router, { kind: 'notice', text: line, tg_message_id: lineId })
            }
            start(p)
            return router.chat.sendFile(p.path ?? '', p.kind === 'photo', { ...t, level: row.level, load, noRetry: true })
          })
          record(p, id)
        } catch (e) {
          // An optional image does not hold the answer back: it is left out when it was refused, when it was certainly not
          // sent, and when a second upload ended with no result as the first did.
          const skip = p.optional && !(e instanceof SessionNotBack) && (e instanceof FileRefused || isFinal(e) || isCertainlyNotSent(e) || p.mayRepeat)
          if (!skip) throw e
          router.logger.debug(`image attach failed for ${p.path ?? ''}: ${errMsg(e)}`)
          flying.delete(p.seq)
          store.partSkip(row.id, p.seq, now())
        }
        i++
      }
    }
  } catch (e) {
    return failedTry(router, st, row, flying, e)
  }
  try {
    return store.outboxGet(row.id)?.settledAt === null ? 'open' : 'sent'
  } catch {
    return 'open'
  }
}

// What a failed try leaves: the part on its way is marked (unknown when nobody knows whether it arrived), and the row
// waits for its next try or fails for good.
function failedTry(router: Router, st: State, row: OutboxRow, flying: ReadonlySet<number>, e: unknown): 'failed' | 'waits' | 'open' {
  const store = storeOf(router)
  const now = router.clock.now()
  const error = errMsg(e)
  const known = e instanceof SessionNotBack || isCertainlyNotSent(e)
  for (const seq of flying) {
    try {
      store.partFail(row.id, seq, error, !known, now)
    } catch (err) {
      router.logger.log(`outbox: the failure of part ${seq} of row ${row.id} was not recorded: ${errMsg(err)}`)
    }
  }
  try {
    // The router is stopping (the queue refuses, or the stop came while the send was out): the row stays as it is and
    // the next start sends it. No try is counted.
    if (st.stopping || /outbound queue is shutting down/.test(error)) return 'waits'
    if (e instanceof SessionNotBack) {
      store.outboxRetry(row.id, now + SESSION_RETRY_MS, error, now)
      return 'waits'
    }
    // A file whose upload ended with no result before, and now again (a slow upload that times out each time): a third
    // upload could be the third copy in the chat. The owner decides.
    const twice = known ? undefined : row.parts.find((p) => flying.has(p.seq) && p.kind !== 'text' && p.mayRepeat)
    if (twice) {
      st.errors.set(row.id, `the upload of ${basename(twice.path ?? '')} ended twice with no result; it may have arrived`)
      store.outboxSettle(row.id, 'failed', now)
      router.logger.log(`outbox: row ${row.id} failed: ${st.errors.get(row.id) ?? ''} (${error})`)
      return 'failed'
    }
    if (isFinal(e) || now - row.createdAt >= OUTBOX_GIVE_UP_MS) {
      st.errors.set(row.id, error)
      store.outboxSettle(row.id, 'failed', now)
      router.logger.log(`outbox: row ${row.id} failed: ${error}`)
      return 'failed'
    }
    const wait = chatErrorOf(e)?.retryAfterMs ?? OUTBOX_RETRY_MS[Math.min(row.attempts, OUTBOX_RETRY_MS.length - 1)]
    store.outboxRetry(row.id, now + wait, error, now)
    return 'waits'
  } catch (err) {
    router.logger.log(`outbox: the failure of row ${row.id} was not recorded: ${errMsg(err)}`)
    return 'open'
  }
}

// ---------- failed and old rows: the owner decides ----------

const NOTICE_RETRY_MS = 60_000
// Whether the owner was asked about this row already (a button of any state stands for the question).
function wasAsked(store: MessagesStore, id: number): boolean {
  return store.outboxAsked(id)
}

// Tells the owner about a row that does not go on by itself, with its two buttons. The button is recorded only after the
// notice went out; a notice that could not be shown is tried again every minute and at the next start.
async function askAbout(router: Router, st: State, id: number): Promise<void> {
  const store = storeOf(router)
  const row = store.outboxGet(id)
  if (!row || row.writer !== 'durable') return
  if (row.klass !== 'answer') {
    // No notice about a notice: a line in the log.
    st.unasked.delete(id)
    return
  }
  const open = row.settledAt === null
  if ((!open && row.state !== 'failed') || wasAsked(store, id)) {
    st.unasked.delete(id)
    return
  }
  // One question per row: a second caller that comes while the notice is on its way (the lane and a timer, or the
  // start) leaves it to the first. The button, which is what says "asked", is written only after the send.
  if (st.asking.has(id) || st.gaveUp.has(id)) return
  st.asking.add(id)
  try {
    await askNow(router, st, row, open)
  } finally {
    st.asking.delete(id)
  }
}

// How often the notice of a row is tried (once a minute) before it is given up until the next start.
const NOTICE_TRIES = 10

async function askNow(router: Router, st: State, row: OutboxRow, open: boolean): Promise<void> {
  const store = storeOf(router)
  const id = row.id
  const name = row.session?.name ?? 'a session'
  const minutes = Math.floor((router.clock.now() - row.createdAt) / 60_000)
  const text = open
    ? `An answer from ${name} from before the restart was not sent (${minutes} min old).`
    : `An answer from ${name} could not be sent: ${st.errors.get(id) ?? row.lastError ?? 'the send failed'}.`
  const ref = randomBytes(6).toString('hex')
  const rows: Rows = [[{ text: open ? 'Send' : 'Try again', data: `ob:${ref}:t` }, { text: 'Drop', data: `ob:${ref}:d` }]]
  const { session: _session, ...own } = row.target
  // The row's own place first. When the chat refuses it there (the topic is gone), General, then the private chat.
  const places: SendTarget[] = [own]
  if (router.groupId !== null && own.dm !== true) {
    if (own.thread !== undefined) places.push({})
    places.push({ dm: true })
  }
  let last: unknown = null
  for (const to of places) {
    let messageId: MessageId
    try {
      messageId = await router.chat.sendText(text, { ...to, rows })
    } catch (e) {
      last = e
      // With no known result the notice may be there: another place could show it twice.
      if (!isCertainlyNotSent(e) && chatErrorOf(e)?.kind !== 'thread-closed') break
      continue
    }
    logOutgoing(router, { kind: 'notice', text, tg_message_id: messageId })
    st.errors.delete(id)
    st.noticeTries.delete(id)
    st.unasked.delete(id)
    const now = router.clock.now()
    try {
      store.button({ kind: 'outbox', ref, messageId, dm: to.dm === true || router.groupId === null, inboxId: null, outboxId: id, payload: { text }, expiresAt: now + ASK_EXPIRE_MS }, now)
    } catch (e) {
      router.logger.log(`outbox: the buttons of the notice for row ${id} were not recorded: ${errMsg(e)}`)
    }
    return
  }
  const tries = (st.noticeTries.get(id) ?? 0) + 1
  st.noticeTries.set(id, tries)
  if (tries >= NOTICE_TRIES) {
    st.unasked.delete(id)
    st.gaveUp.add(id)
    router.logger.log(`outbox: the notice for row ${id} is given up after ${tries} tries (${errMsg(last)}); the next start asks again`)
    return
  }
  st.unasked.add(id)
  router.logger.log(`outbox: the notice for row ${id} was not sent: ${errMsg(last)}`)
}

async function askFailed(router: Router, st: State, id: number): Promise<void> {
  await askAbout(router, st, id)
  arm(router, st)
}

// The notices that are still owed: failed rows nobody was told about (also those of the router before), and the rows
// that were too old to send at the start.
async function askPending(router: Router, st: State): Promise<void> {
  if (router.outbox !== 'durable' || st.stopping) return
  let ids: number[] = []
  try {
    ids = [...new Set([...st.unasked, ...st.stale, ...storeOf(router).outboxUnasked(router.clock.now() - UNASKED_KEEP_MS)])]
  } catch (e) {
    router.logger.log(`outbox read failed: ${errMsg(e)}`)
  }
  for (const id of ids) await askAbout(router, st, id)
}

// After a tap on the buttons of a row (handlers/outbox-button.ts). Try again / Send: a held row goes on, and a new row
// written for the old one is found by the pump. Drop: the row is left alone for good.
export function afterOutboxTap(router: Router, id: number, action: 'try' | 'drop'): void {
  const st = stateOf(router)
  st.stale.delete(id)
  st.unasked.delete(id)
  if (action === 'drop') {
    st.held.add(id)
    return
  }
  st.held.delete(id)
  st.before.delete(id)
  void pump(router)
}

// ---------- sending ----------

// The outcome of a row as the store has it.
function resultOf(st: State, store: MessagesStore, id: number, joined: boolean): SendResult {
  const row = store.outboxGet(id)
  const messageIds = (row?.parts ?? []).flatMap((p) => (p.state === 'sent' && p.messageId !== null ? [p.messageId] : []))
  if (!row || row.state === 'failed' || row.state === 'dropped') {
    return { state: 'failed', messageIds, joined, outboxId: id, error: st.errors.get(id) ?? row?.lastError ?? 'send failed' }
  }
  return { state: row.settledAt === null ? 'queued' : 'sent', messageIds, joined, outboxId: id }
}

// Writes the message as a row with all its parts, or joins the row of the same message, and waits up to `waitMs` for it
// to be through. 'queued': it is stored and will go out by itself.
export async function sendDurable(router: Router, msg: NewOutbox, waitMs: number, live?: Live): Promise<SendResult> {
  const st = stateOf(router)
  const store = storeOf(router)
  recover(router, st)
  const now = router.clock.now()
  const existing = joinable(store, msg, now)
  let id: number
  let joined: boolean
  if (existing) {
    id = existing.id
    joined = true
  } else {
    const made = store.enqueue({ ...msg, writer: 'durable' }, now, { carryFrom: failedBefore(store, msg) })
    id = made.id
    joined = made.joined
    crashPoint('outbox:after-enqueue')
    if (!joined && live) st.live.set(id, live)
  }
  if (store.outboxGet(id)?.settledAt === null) {
    // Woken when the row is settled, or is set aside. A row that waits for its next try keeps the caller waiting.
    const settled = new Promise<void>((resolve) => {
      st.waiters.set(id, [...(st.waiters.get(id) ?? []), resolve])
    })
    void pump(router)
    if (Number.isFinite(waitMs)) {
      let timer: unknown
      const late = new Promise<void>((resolve) => {
        timer = router.clock.setTimer(resolve, waitMs)
      })
      await Promise.race([settled, late])
      router.clock.clearTimer(timer)
    } else await settled
  }
  const res = resultOf(st, store, id, joined)
  if (res.state === 'queued' && !joined) st.told.add(id)
  return res
}

// The parts of an answer of a session, as the outbox keeps them: each text chunk, then the files, then the images named
// in the text (optional). Room is left in every chunk for the visible id.
function answerParts(router: Router, s: Session, text: string, paths: string[], format: SessionFormat): { chunks: string[]; parts: NewOutbox['parts'] } {
  const chunks = text.trim() ? formatForSession(labelOf(s), text, router.secrets, format, textLimit(router.chat) - MARK_ROOM) : []
  return {
    chunks,
    parts: [
      ...chunks.map((body) => ({ kind: 'text' as const, body })),
      ...paths.map((path) => ({ kind: isImagePath(path) ? ('photo' as const) : ('file' as const), path })),
      ...mentionedImages(router, s, text, paths).map((path) => ({ kind: 'photo' as const, path, optional: true })),
    ],
  }
}

function answerRow(router: Router, s: Session, text: string, kind: Kind, paths: string[], source: OutboundSource, format: SessionFormat, level: NotifyLevel, parts: NewOutbox['parts']): NewOutbox {
  const keys = outboundKeys(kind, text, paths)
  // The session's topic (or General), and the message the answer quotes: both fixed now, when the row is written.
  const target: SendTarget = { ...sendTarget(router, outKindFor(kind, source), s), session: String(s.key) }
  return {
    idemKey: keys.key,
    bodyKey: keys.bodyKey,
    source,
    klass: 'answer',
    kind,
    session: sessionRef(s),
    turn: s.outbound.turnNumber(router.clock.now()),
    inboxId: null,
    target,
    replyTo: quotedMessage(s, kind, source, target) ?? null,
    format: format === 'markdown' ? 'markdown' : null,
    level,
    parts,
  }
}

// The row is stored and failed for good: the owner is asked about it under a notice (Try again / Drop).
export class OutboxFailed extends Error {}

// sendForSession with config outbox "durable": the same result and the same throw as the old path, except that it waits
// REPLY_WAIT_MS at most. `queued`: the answer is stored and goes out by itself.
export async function sendAnswerDurable(
  router: Router, s: Session, text: string, kind: Kind, paths: string[], source: OutboundSource,
  format: SessionFormat = 'markdown', level: NotifyLevel = DEFAULT_LEVEL,
): Promise<{ deduped: boolean; messageIds: MessageId[]; queued?: boolean }> {
  const all = answerParts(router, s, text, paths, format)
  if (all.parts.length === 0) return { deduped: false, messageIds: [] }
  // A message the ledger of before sent in the last two minutes (the first start with "durable"): its sent parts are not
  // sent again. The ledger counts the text as one part.
  const before = s.outbound.legacySent(outboundKeys(kind, text, paths).key)
  const ledgerParts = (all.chunks.length > 0 ? 1 : 0) + (all.parts.length - all.chunks.length)
  if (before && before.parts >= ledgerParts) return { deduped: before.messageIds.length > 0, messageIds: before.messageIds }
  const skip = before ? (all.chunks.length > 0 ? all.chunks.length + before.parts - 1 : before.parts) : 0
  const msg = answerRow(router, s, text, kind, paths, source, format, level, all.parts.slice(skip))
  const res = await sendDurable(router, msg, REPLY_WAIT_MS, { s, kind, text })
  if (res.state === 'failed') throw new OutboxFailed(res.error ?? 'send failed')
  if (res.state === 'queued') return { deduped: false, messageIds: res.messageIds, queued: true }
  if (res.messageIds.length > 0) markSent(s, kind, router.clock.now())
  return { deduped: res.joined && res.messageIds.length > 0, messageIds: res.messageIds }
}

// A notice the owner must see (a refusal, a waiting line, a start that failed): stored and sent like an answer, so a chat
// that is down for a while gets it afterwards. Every notice is its own row: two with the same words are both sent.
export async function sayDurable(router: Router, text: string, replyTo: MessageId | undefined, to: SendTarget, level: NotifyLevel): Promise<void> {
  const msg: NewOutbox = {
    idemKey: `notice:${randomBytes(8).toString('hex')}`, bodyKey: '', source: 'notice', klass: 'notice', session: null, turn: 0, inboxId: null,
    target: to, replyTo: replyTo ?? null, format: null, level, parts: [{ kind: 'text', body: text }],
  }
  const res = await sendDurable(router, msg, REPLY_WAIT_MS)
  if (res.state !== 'sent') router.logger.log(res.state === 'queued' ? 'send queued: the chat is not reachable now' : `send failed: ${res.error ?? ''}`)
}

// ---------- shadow ----------

// The row written beside a send of the old path (config outbox "shadow"). The old path asks it for the texts with their
// visible ids and tells it what happened. Whatever fails in here is logged and changes nothing of the send.
export type Shadow = {
  // The chunks of the text group about to go out (the unsent tail of the message's chunks), as they go to the chat, and
  // the callbacks that record them.
  texts(chunks: readonly string[]): { texts: string[]; hooks: ChunkHooks }
  // A file part, by its place in the ledger's parts.
  fileStart(index: number): void
  fileDone(index: number, id: MessageId): void
  // The part on its way failed.
  failed(e: unknown): void
  // The send is over: `ok` when every part is through or given up.
  close(ok: boolean): void
}

export function openShadow(router: Router, s: Session, text: string, kind: Kind, paths: string[], source: OutboundSource, format: SessionFormat, level: NotifyLevel, chunkCount: number): Shadow {
  let row: OutboxRow | null = null
  let dead = false
  const flying = new Set<number>()
  const now = (): number => router.clock.now()
  const safe = (what: string, fn: () => void): void => {
    if (dead) return
    try {
      fn()
    } catch (e) {
      router.logger.log(`outbox shadow: ${what} failed: ${errMsg(e)}`)
    }
  }
  // Written at the first part that really goes out, so a send the ledger answers by itself (a duplicate) writes no row.
  const open = (): OutboxRow | null => {
    if (row || dead) return row
    try {
      const store = storeOf(router)
      const msg = answerRow(router, s, text, kind, paths, source, format, level, answerParts(router, s, text, paths, format).parts)
      const made = store.enqueue({ ...msg, writer: 'shadow' }, now(), { carryFrom: failedBefore(store, msg) })
      if (made.joined) {
        // The store holds this message as sent, the ledger does not: the ledger decides, and this send has no row.
        dead = true
        router.logger.log(`outbox shadow: row ${made.id} already holds this message; the send goes out without an id`)
        return null
      }
      row = store.outboxGet(made.id)
    } catch (e) {
      dead = true
      router.logger.log(`outbox shadow: write failed: ${errMsg(e)}`)
    }
    return row
  }
  const fileSeq = (index: number): number => chunkCount + index - (chunkCount > 0 ? 1 : 0)
  return {
    texts(chunks) {
      const r = open()
      if (!r) return { texts: [...chunks], hooks: {} }
      const first = chunkCount - chunks.length
      const heads = headsOf(s)
      return {
        texts: chunks.map((c, i) => wireText(c, heads, r.parts[first + i]?.mark ?? null, false)),
        hooks: {
          onChunkStart: (i) => safe('part start', () => {
            flying.add(first + i)
            storeOf(router).partStart(r.id, first + i, now())
          }),
          onChunkSent: (i, id) => safe('part done', () => {
            flying.delete(first + i)
            storeOf(router).partDone(r.id, first + i, id, now())
          }),
        },
      }
    },
    fileStart(index) {
      const r = open()
      if (r) safe('part start', () => {
        flying.add(fileSeq(index))
        storeOf(router).partStart(r.id, fileSeq(index), now())
      })
    },
    fileDone(index, id) {
      const r = row
      if (r) safe('part done', () => {
        flying.delete(fileSeq(index))
        storeOf(router).partDone(r.id, fileSeq(index), id, now())
      })
    },
    failed(e) {
      const r = row
      if (r) safe('part fail', () => {
        for (const seq of flying) {
          const optional = r.parts[seq]?.optional === true
          if (optional) storeOf(router).partSkip(r.id, seq, now())
          else storeOf(router).partFail(r.id, seq, errMsg(e), !isCertainlyNotSent(e), now())
        }
        flying.clear()
      })
    },
    close(ok) {
      const r = row
      if (r) safe('settle', () => {
        const store = storeOf(router)
        if (store.outboxGet(r.id)?.settledAt !== null) return
        if (ok) router.logger.log(`outbox shadow: row ${r.id} was sent with a part not recorded`)
        store.outboxSettle(r.id, ok ? 'sent' : 'failed', now())
      })
    },
  }
}

// ---------- the start ----------

// After the chat is connected, once: what the router before left open goes on, oldest first. A row over 30 minutes old is
// not sent by itself; it stays open and is counted in `asked`.
export async function resumeAtStart(router: Router): Promise<{ resumed: number; asked: number }> {
  if (router.outbox !== 'durable') {
    const off = states.get(router)
    const n = off?.left ?? 0
    if (off && n > 0) {
      const text = n === 1
        ? '1 answer written before the restart was not sent: the outbox is switched off now (config outbox). Ask the session for it again.'
        : `${n} answers written before the restart were not sent: the outbox is switched off now (config outbox). Ask the sessions for them again.`
      try {
        const id = await router.chat.sendText(text, {})
        // Counted down only now: a notice that did not go out is said when the chat connects the next time.
        off.left -= n
        logOutgoing(router, { kind: 'notice', text, tg_message_id: id })
      } catch (e) {
        router.logger.log(`send failed: ${errMsg(e)}`)
      }
    }
    return { resumed: 0, asked: 0 }
  }
  const st = stateOf(router)
  if (st.resumed) return { resumed: 0, asked: 0 }
  st.resumed = true
  recover(router, st)
  const resumed = st.before.size
  const asked = st.stale.size
  if (resumed > 0 || asked > 0) router.logger.log(`outbox: ${resumed} answer(s) of before the restart go out now, ${asked} too old to send unasked`)
  await askPending(router, st)
  await pump(router)
  return { resumed, asked }
}
