// The outbox (config outbox): an answer is written to the message store (messages.db) with all its parts, and sent from
// there. "memory": not used, answers go out as before (send.ts). "shadow": the old path sends, and the row and its parts
// are written beside it and settled from its result. "durable": the row is written first and the pump sends it part by
// part, so a router that dies in the middle sends the rest at its next start: a part that was through is not sent again,
// and the one part that was on its way goes out with the note of a possible repeat.
import { labelOf } from '../brain/sessions.ts'
import { MARK_ROOM, wireText } from '../brain/outbox-label.ts'
import { ChatError, chatErrorOf, type ChunkHooks, type MessageId, type SendTarget } from '../brain/chat-types.ts'
import type { MessagesStore, NewOutbox, OutboxPart, OutboxRow, SessionRef } from '../brain/messages-types.ts'
import { DEFAULT_LEVEL, type NotifyLevel } from '../brain/notify-level.ts'
import type { Kind } from '../adapters/channel/protocol.ts'
import type { Router } from './core.ts'
import { crashPoint } from './crashpoint.ts'
import { errMsg } from './log.ts'
import { DUPLICATE_WINDOW_MS, outboundKeys, type OutboundSource, type OutboxView } from './outbound.ts'
import { sessionRef } from './outcome.ts'
import { SESSION_BACKEND, logOutgoing, mentionedImages, quotedMessage, recordMsg, scheduleSave, storedFileRefusal } from './send.ts'
import { formatForSession, isImagePath, markSent, pushHistory, textLimit, type Session, type SessionFormat, type SessionKey } from './state.ts'
import { inTopic, outKindFor, sendTarget } from './topics.ts'

export type OutboxMode = 'memory' | 'shadow' | 'durable'
export type { NewOutbox }

// A row older than this at start is not sent by itself: the owner is asked first.
export const OUTBOX_STALE_MS = 30 * 60_000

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
  asked: number
  live: Map<number, Live>
  waiters: Map<number, Array<() => void>>
  // Why a row of this router failed, for the caller that waits for it (the store keeps the error of a part on its way only).
  errors: Map<number, string>
}

const states = new WeakMap<Router, State>()

function stateOf(router: Router): State {
  let st = states.get(router)
  if (!st) {
    st = { recovered: false, resumed: false, lanes: new Map(), held: new Set(), before: new Set(), asked: 0, live: new Map(), waiters: new Map(), errors: new Map() }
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

// A file part that failed the file rules right before its send (send.ts storedFileRefusal). It was not sent, and a retry
// would be refused the same way: the part fails for good.
export class FileRefused extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'FileRefused'
  }
}

// The Node error codes along the chain of causes of an error.
function causeCodes(e: unknown): string[] {
  const out: string[] = []
  let at: unknown = e
  for (let i = 0; i < 6 && at !== null && typeof at === 'object'; i++) {
    const code = (at as { code?: unknown }).code
    if (typeof code === 'string') out.push(code)
    at = (at as { cause?: unknown }).cause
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
    try {
      s.outbound.seedTurn(storeOf(router).outboxLastTurn(String(s.key)))
    } catch (e) {
      router.logger.log(`outbox read failed: ${errMsg(e)}`)
    }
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

// A message that failed part-way and is sent again makes a new row. The parts that were through in the failed row are
// taken over as sent, with their message ids, so only the rest goes out.
function carryOver(store: MessagesStore, id: number, msg: NewOutbox, now: number): void {
  if (msg.session?.key == null || msg.turn === null) return
  const before = store.outboxOfTurn(msg.session.key, msg.turn).filter((r) => r.id < id && r.idemKey === msg.idemKey && r.state === 'failed').at(-1)
  const row = before ? store.outboxGet(id) : null
  if (!before || !row) return
  for (const p of row.parts) {
    const old = before.parts[p.seq]
    if (!old || old.state !== 'sent' || old.messageId === null || old.body !== p.body || old.path !== p.path) continue
    store.partStart(id, p.seq, now)
    store.partDone(id, p.seq, old.messageId, now)
  }
}

// ---------- what a sent part leaves behind ----------

// The live session a row belongs to, when it is registered.
function sessionOfRow(router: Router, row: OutboxRow): Session | null {
  const key = row.session?.key
  return key == null ? null : (router.registry.get(key as SessionKey) ?? null)
}

// The kind the chat log names for a row found at start (the row keeps the source, not the kind).
function kindOfRow(row: OutboxRow): Kind {
  return row.source === 'notify' ? 'requested' : 'response'
}

// The message map, the chat log and the audit line of one part that went out, as the old path writes them. The log and
// the audit get the body: the visible id is not part of the text.
function noteSent(router: Router, row: OutboxRow, p: OutboxPart, id: MessageId, to: SendTarget, live: Live | undefined): void {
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

// Once per router, before the first send: a part the router before left in `sending` has no known result, and the rows
// it left open are sorted into those that go on when the chat is connected and those too old to send unasked.
function recover(router: Router, st: State): void {
  if (st.recovered) return
  st.recovered = true
  try {
    const now = router.clock.now()
    const n = storeOf(router).markUnknownAfterCrash(now)
    if (n > 0) router.logger.log(`outbox: ${n} part(s) were on their way when the router stopped; they go out again as possible repeats`)
    for (const r of storeOf(router).outboxOpen(now)) {
      if (now - r.createdAt > OUTBOX_STALE_MS) {
        st.held.add(r.id)
        st.asked++
      } else st.before.add(r.id)
    }
  } catch (e) {
    router.logger.log(`outbox recovery failed: ${errMsg(e)}`)
  }
}

// Rows of one conversation stay in order: the owner's private chat (every send, while no group is bound), or a topic of
// the group.
function conversationOf(router: Router, row: OutboxRow): string {
  return row.target.dm === true || router.groupId === null ? 'dm' : `home|${row.target.thread ?? ''}`
}

function openRows(router: Router, st: State): OutboxRow[] {
  return storeOf(router).outboxOpen(router.clock.now()).filter((r) => !st.held.has(r.id))
}

// Sends the open rows, oldest first. One lane per conversation runs at a time; a call while lanes run starts the lanes
// that are missing and waits for all of them.
export async function pump(router: Router): Promise<void> {
  if (router.outbox !== 'durable') return
  const st = stateOf(router)
  recover(router, st)
  let rows: OutboxRow[]
  try {
    rows = openRows(router, st)
  } catch (e) {
    router.logger.log(`outbox read failed: ${errMsg(e)}`)
    return
  }
  for (const key of new Set(rows.map((r) => conversationOf(router, r)))) {
    if (st.lanes.has(key)) continue
    const lane = runLane(router, st, key).finally(() => st.lanes.delete(key))
    st.lanes.set(key, lane)
  }
  await Promise.all([...st.lanes.values()])
}

async function runLane(router: Router, st: State, key: string): Promise<void> {
  for (;;) {
    let row: OutboxRow | undefined
    try {
      row = openRows(router, st).find((r) => conversationOf(router, r) === key)
    } catch (e) {
      router.logger.log(`outbox read failed: ${errMsg(e)}`)
    }
    if (!row || (st.before.has(row.id) && !st.resumed)) return
    await sendRow(router, st, row)
    // A row that is still open was sent or failed without a record of it. It is left alone, so the lane cannot spin on it.
    let after: OutboxRow | null = null
    try {
      after = storeOf(router).outboxGet(row.id)
    } catch {
      after = null
    }
    if (!after || after.settledAt === null) {
      st.held.add(row.id)
      router.logger.log(`outbox: row ${row.id} is still open after its send; it is left for the next start`)
    }
    st.live.delete(row.id)
    wake(st, row.id)
  }
}

function wake(st: State, id: number): void {
  const list = st.waiters.get(id)
  st.waiters.delete(id)
  for (const fn of list ?? []) fn()
}

// One row: its unsent parts in order. Text parts that follow each other go out as one chunk group. A part that fails
// ends the row as failed (no retry yet); an optional part that fails is skipped.
async function sendRow(router: Router, st: State, row: OutboxRow): Promise<void> {
  const store = storeOf(router)
  const live = st.live.get(row.id)
  const s = live?.s ?? sessionOfRow(router, row)
  const heads = headsOf(row.session)
  const now = (): number => router.clock.now()
  let to: SendTarget = row.target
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
            left.map((g) => wireText(g.body ?? '', heads, g.mark, g.mayRepeat)),
            {
              ...t,
              ...(left[0].seq === 0 && row.replyTo !== null ? { replyTo: row.replyTo } : {}),
              ...(row.format === 'markdown' ? { format: 'markdown' as const } : {}),
              level: row.level,
              ...hooks,
            },
          )
        })
        // The whole text is through: the session's history gets it once, as the session wrote it.
        if (live && end === row.parts.filter((x) => x.kind === 'text').length) pushHistory(live.s, 'agent', live.text, router.secrets)
        i = end
      } else {
        try {
          // The file is checked by the chat port right before each try (ChatPort.sendFile verify): after its wait in the
          // rate queue, and again when the queue tries a second time. Left open, as in every mode: the adapter opens the
          // file by its path a moment after the check.
          const verify = (): void => {
            const refusal = storedFileRefusal(router, s, p.path ?? '')
            if (refusal !== null) throw new FileRefused(refusal)
          }
          const id = await within((t) => {
            start(p)
            return router.chat.sendFile(p.path ?? '', p.kind === 'photo', { ...t, level: row.level, verify })
          })
          record(p, id)
        } catch (e) {
          if (!p.optional) throw e
          router.logger.debug(`image attach failed for ${p.path ?? ''}: ${errMsg(e)}`)
          flying.delete(p.seq)
          store.partSkip(row.id, p.seq, now())
        }
        i++
      }
    }
  } catch (e) {
    const error = errMsg(e)
    st.errors.set(row.id, error)
    try {
      for (const seq of flying) {
        try {
          store.partFail(row.id, seq, error, !isCertainlyNotSent(e), now())
        } catch (err) {
          router.logger.log(`outbox: the failure of part ${seq} of row ${row.id} was not recorded: ${errMsg(err)}`)
        }
      }
      store.outboxSettle(row.id, 'failed', now())
    } catch (err) {
      router.logger.log(`outbox: the failure of row ${row.id} was not recorded: ${errMsg(err)}`)
    }
  }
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
    const made = store.enqueue(msg, now)
    id = made.id
    joined = made.joined
    crashPoint('outbox:after-enqueue')
    if (!joined) {
      carryOver(store, id, msg, now)
      if (live) st.live.set(id, live)
    }
  }
  if (store.outboxGet(id)?.settledAt === null) {
    const settled = new Promise<void>((resolve) => {
      st.waiters.set(id, [...(st.waiters.get(id) ?? []), resolve])
    })
    // When the pump is through and the row is still open (it waits for the chat, or could not be recorded), the wait ends
    // too: the row is stored and goes out later.
    void pump(router).then(() => {
      if (!st.before.has(id) || st.resumed) wake(st, id)
    })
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
  st.errors.delete(id)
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
    session: sessionRef(s),
    turn: s.outbound.turnNumber(),
    inboxId: null,
    target,
    replyTo: quotedMessage(s, kind, source, target) ?? null,
    format: format === 'markdown' ? 'markdown' : null,
    level,
    parts,
  }
}

// sendForSession with config outbox "durable": the same result and the same throw as the old path.
export async function sendAnswerDurable(
  router: Router, s: Session, text: string, kind: Kind, paths: string[], source: OutboundSource,
  format: SessionFormat = 'markdown', level: NotifyLevel = DEFAULT_LEVEL,
): Promise<{ deduped: boolean; messageIds: MessageId[] }> {
  const all = answerParts(router, s, text, paths, format)
  if (all.parts.length === 0) return { deduped: false, messageIds: [] }
  // A message the ledger of before sent in the last two minutes (the first start with "durable"): its sent parts are not
  // sent again. The ledger counts the text as one part.
  const before = s.outbound.legacySent(outboundKeys(kind, text, paths).key)
  const ledgerParts = (all.chunks.length > 0 ? 1 : 0) + (all.parts.length - all.chunks.length)
  if (before && before.parts >= ledgerParts) return { deduped: before.messageIds.length > 0, messageIds: before.messageIds }
  const skip = before ? (all.chunks.length > 0 ? all.chunks.length + before.parts - 1 : before.parts) : 0
  const msg = answerRow(router, s, text, kind, paths, source, format, level, all.parts.slice(skip))
  const res = await sendDurable(router, msg, Number.POSITIVE_INFINITY, { s, kind, text })
  if (res.state === 'failed') throw new Error(res.error ?? 'send failed')
  if (res.messageIds.length > 0) markSent(s, kind, router.clock.now())
  return { deduped: res.joined && res.messageIds.length > 0, messageIds: res.messageIds }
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
      const made = store.enqueue(msg, now())
      if (made.joined) {
        // The store holds this message as sent, the ledger does not: the ledger decides, and this send has no row.
        dead = true
        router.logger.log(`outbox shadow: row ${made.id} already holds this message; the send goes out without an id`)
        return null
      }
      carryOver(store, made.id, msg, now())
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
  if (router.outbox !== 'durable') return { resumed: 0, asked: 0 }
  const st = stateOf(router)
  if (st.resumed) return { resumed: 0, asked: 0 }
  st.resumed = true
  recover(router, st)
  const resumed = st.before.size
  const asked = st.asked
  if (resumed > 0 || asked > 0) router.logger.log(`outbox: ${resumed} answer(s) of before the restart go out now, ${asked} too old to send unasked`)
  await pump(router)
  return { resumed, asked }
}
