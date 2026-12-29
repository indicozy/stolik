// Config `buttons: "durable"`: permission prompts and questions over a restart. With `buttons` in memory every function
// here does nothing and says so, and the handlers work on router.pending as before. With "durable":
//  - a prompt is a row from the moment it is asked: the request id, the process that asked, the redacted details, and
//    what the owner was shown. A tap reads that row once and acts on what it read: the refusal of Allow, the expiry, the
//    session and the claim all come from the same row.
//  - the verdict goes only to the process that asked (same pid, same start time, same key and folder), never to a session
//    that merely sits in the same folder or was resumed from it. Only Claude sessions are found again after a restart.
//  - the expiry counts from the first request.
//  - nothing is answered by itself. The one thing a start repeats is a tap that was claimed and cut off by the end of the
//    router: the same verdict, to the same process, within the expiry, once.
//  - a question or a plan approval needs the connection of the hook that asked, which ends with the router: at the start
//    its message says that it went back to the desk.
// When in doubt, nothing is allowed.
import { randomBytes } from 'node:crypto'
import { setPendingMarker } from '../adapters/hooks/pending-marker.ts'
import { APPROVAL_EXPIRED_TEXT, PERMISSION_TTL_MS, permissionRefusal, verdictLabel } from '../brain/approvals.ts'
import type { MessageId, SendTarget } from '../brain/chat-types.ts'
import { answeredAtDesk, type CallKey } from '../brain/posttool.ts'
import type { Session } from '../brain/sessions.ts'
import { syncPendingMarker } from './approvals.ts'
import { say } from './send.ts'
import { dropShown, HANDLED_TEXT, rowsOf } from './buttons.ts'
import type { Router } from './core.ts'
import { crashPoint } from './crashpoint.ts'
import { findSession, rightsFit } from './dispatch.ts'
import { errMsg } from './log.ts'
import { sessionRef } from './outcome.ts'
import { openPermRows, type PermRow, type StoredPerm } from './perm-store.ts'
import type { PendingAsk, PendingPerm } from './shared.ts'
import { lastMessageId } from './shared.ts'
import { ASK_TTL_MS } from './ask.ts'

export const NOT_BACK_TEXT = 'The session is not back yet. Try again in a moment.'
export const GONE_TEXT = 'Answered or expired. Look at the desk.'
export const QUESTION_AT_DESK_TEXT = 'This question went back to the desk at the restart.'
const OVER_TEXT = 'Expired or already answered.'
// A tap or a typed verdict in the moment before the prompt's message is recorded in its row.
export const NOT_SHOWN_TEXT = 'Try again in a moment.'

// The row of a prompt that is in router.pending (by the row's id). An entry without one is a prompt of memory only.
const linked = new WeakMap<PendingPerm, number>()

function entryOf(router: Router, r: PermRow): PendingPerm | null {
  const p = router.pending.get(r.v.requestId)
  return p && linked.get(p) === r.b.id ? p : null
}

export function hasPermRow(p: PendingPerm): boolean {
  return linked.has(p)
}

function sameData(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function editOff(router: Router, r: PermRow, note: string): void {
  if (r.b.messageId !== null) router.chat.editText(r.b.messageId, `${r.v.text}\n\n${note}`, null, 'urgent').catch(() => {})
}

// Ends a row with what its message says from now on, and the entry and the marker that went with it.
function endRow(router: Router, r: PermRow, note: string | null): void {
  const messages = router.buttonRows
  if (!messages) return
  const now = router.clock.now()
  try {
    if (r.b.state === 'claimed') messages.finishButton(r.b.id, 'interrupted', now)
    else messages.voidButton(r.b.id, now)
  } catch (e) {
    router.logger.log(`permission row not ended: ${errMsg(e)}`)
  }
  const p = entryOf(router, r)
  if (p) router.pending.delete(r.v.requestId)
  if (note !== null) editOff(router, r, note)
  syncPendingMarker(router, r.v.pid)
}

// The row of a new prompt, written before the prompt is sent. Earlier prompts with the same request id are over: the id is
// the session's own, so one from another session is another request, and a tap on the old message must not answer the new
// one. A repeat from the same process keeps the time of its first request.
export function keepPerm(router: Router, requestId: string, p: PendingPerm): void {
  const messages = router.buttonRows
  if (!messages) return
  const now = router.clock.now()
  const s = p.session
  for (const old of openPermRows(router).filter((r) => r.v.requestId === requestId)) {
    if (old.b.state === 'live' && old.v.pid !== null && old.v.pid === s.pid && old.v.start !== '' && old.v.start === s.start) p.createdAt = Math.min(p.createdAt, old.v.createdAt)
    // The new prompt has taken the place of the old one in router.pending already.
    endRow(router, old, GONE_TEXT)
  }
  let id: number | null = null
  try {
    const v: StoredPerm = {
      requestId, session: sessionRef(s), pid: s.pid, start: s.start, text: p.text, details: p.details,
      redacted: p.redacted, shown: p.shown, expanded: p.expanded, createdAt: p.createdAt,
    }
    const ref = `${requestId}-${randomBytes(6).toString('hex')}`
    id = messages.button({ kind: 'perm', ref, messageId: null, dm: false, inboxId: null, outboxId: null, payload: v, expiresAt: p.createdAt + PERMISSION_TTL_MS }, now)
    // The store redacts what it writes. When the row does not hold the request as it came in, part of it is hidden from
    // every later router: such a request can only be denied, from now on and after a restart.
    const kept = messages.buttonBy('perm', ref)?.payload as StoredPerm | undefined
    if (!kept || !sameData(kept.details, v.details) || !sameData(kept.text, v.text)) {
      p.redacted = true
      messages.updateButton(id, { ...(kept ?? v), redacted: true }, now)
    }
    linked.set(p, id)
  } catch (e) {
    // Without a row the prompt is one of memory only. What was kept of it is not known, so it can only be denied. A row
    // that was written half is ended: it must not stand for a prompt nobody is linked to.
    p.redacted = true
    router.logger.log(`permission prompt not kept: ${errMsg(e)}`)
    try {
      if (id !== null) messages.voidButton(id, now)
    } catch (e2) {
      router.logger.log(`half-kept permission row not ended: ${errMsg(e2)}`)
    }
  }
}

function rowOfEntry(router: Router, p: PendingPerm): PermRow | null {
  const id = linked.get(p)
  if (id === undefined) return null
  return openPermRows(router).find((r) => r.b.id === id) ?? null
}

// The message that carries the prompt, once it is sent.
export function placePerm(router: Router, p: PendingPerm, messageId: MessageId, to: SendTarget): void {
  const messages = router.buttonRows
  const r = messages ? rowOfEntry(router, p) : null
  if (!messages || !r || r.b.state !== 'live') return
  try {
    const now = router.clock.now()
    messages.placeButton(r.b.id, messageId, to.dm === true, now)
    messages.updateButton(r.b.id, { ...r.v, to }, now)
  } catch (e) {
    router.logger.log(`permission prompt not placed: ${errMsg(e)}`)
  }
}

// What the owner has been shown changed (See more): the row follows, so the next router refuses or offers Allow as this one.
export function syncPermView(router: Router, p: PendingPerm): void {
  const messages = router.buttonRows
  const r = messages ? rowOfEntry(router, p) : null
  if (!messages || !r || r.b.state !== 'live') return
  try {
    // A request that was redacted stays so, whatever the entry says.
    messages.updateButton(r.b.id, { ...r.v, shown: p.shown, expanded: p.expanded, redacted: r.v.redacted || p.redacted }, router.clock.now())
  } catch (e) {
    router.logger.log(`permission view not kept: ${errMsg(e)}`)
  }
}

// The prompt of an entry ended in a way that is not a verdict from the chat (expired, answered at the desk, its session
// ended, pushed out): its row ends with it. The caller removes the entry and edits the message, as before.
export function endPermRow(router: Router, p: PendingPerm): void {
  const messages = router.buttonRows
  const id = linked.get(p)
  if (!messages || id === undefined) return
  linked.delete(p)
  try {
    messages.voidButton(id, router.clock.now())
  } catch (e) {
    router.logger.log(`permission row not ended: ${errMsg(e)}`)
  }
}

// The process that asked, as a connected session of this router. Null: it is not here (not back yet, or gone).
function sameProcess(router: Router, v: StoredPerm): Session | null {
  if (v.session.agent !== 'claude' || v.pid === null || v.start === '') return null
  const s = findSession(router, v.session)
  if (!s || s.agent !== 'claude' || s.pid !== v.pid || s.start !== v.start || String(s.key) !== v.session.key || s.cwd !== v.session.cwd) return null
  return rightsFit(s, v.session) ? s : null
}

// Whether the process that asked still runs (it may register again in a moment).
function processLives(router: Router, v: StoredPerm): boolean {
  if (v.session.agent !== 'claude' || v.pid === null || v.start === '') return false
  // A session that holds this pid with another start time is another process.
  if (router.registry.list().some((s) => s.pid === v.pid && s.start !== v.start)) return false
  return router.platform.pidAlive(v.pid) && router.platform.processStart(v.pid) === v.start
}

// A time that cannot be read counts as expired.
function expired(r: PermRow, now: number): boolean {
  if (!Number.isFinite(r.b.expiresAt) || !Number.isFinite(r.v.createdAt)) return true
  return now >= r.b.expiresAt || now - r.v.createdAt >= PERMISSION_TTL_MS
}

// Puts the entry of a kept prompt back, for the session that is its process. The view is the row's.
function restore(router: Router, r: PermRow, s: Session): PendingPerm {
  const p: PendingPerm = {
    session: s, messageId: r.b.messageId, text: r.v.text, details: r.v.details, redacted: r.v.redacted, shown: r.v.shown, expanded: r.v.expanded,
    createdAt: r.v.createdAt,
    // No reminder after a restart: nothing is sent about a prompt by a timer of a router that did not ask it.
    reminded: true,
  }
  linked.set(p, r.b.id)
  router.pending.set(r.v.requestId, p)
  syncPendingMarker(router, s.pid)
  return p
}

// The session a verdict of this row goes to: the one that asked. 'later': its process runs and is not connected now.
// 'gone': it will not come back, or it is another process, or not a Claude session.
function sessionOf(router: Router, r: PermRow): Session | 'later' | 'gone' {
  const p = entryOf(router, r)
  // A prompt of this run: the session object is the one that asked.
  if (p && router.registry.list().includes(p.session) && router.agentFor(p.session.key).isConnected(p.session.key)) return p.session
  if (p && r.v.session.agent !== 'claude') return 'gone'
  // Another prompt has this request id in memory: this row is not the one in front.
  if (!p && router.pending.has(r.v.requestId)) return 'gone'
  const s = sameProcess(router, r.v)
  if (s) {
    if (!p) restore(router, r, s)
    return s
  }
  return processLives(router, r.v) ? 'later' : 'gone'
}

// The newest open row of a request id: the one a tap or a typed verdict is about.
function rowFor(router: Router, requestId: string): PermRow | null {
  const rows = openPermRows(router).filter((r) => r.v.requestId === requestId)
  return rows.find((r) => r.b.state === 'live') ?? rows[0] ?? null
}

// Whether a kept prompt has this request id (a typed verdict is then about it, and is not a message for a session).
export function permKept(router: Router, requestId: string): boolean {
  return rowFor(router, requestId) !== null
}

// The entry behind See more: the one in memory, put back first when its session is here again. 'later': the prompt is
// kept and its session is not back. Null: nothing is known of it (as before).
export function permEntry(router: Router, requestId: string): PendingPerm | 'later' | null {
  const p = router.pending.get(requestId)
  if (p || !router.buttonRows) return p ?? null
  const r = rowFor(router, requestId)
  if (!r || r.b.state !== 'live' || expired(r, router.clock.now())) return null
  const s = sessionOf(router, r)
  if (s === 'later') return 'later'
  return s === 'gone' ? null : router.pending.get(requestId) ?? null
}

// 'memory': there is no row for this request, the map decides as before. 'refused': Allow on a request not shown in full.
// 'no': nothing was sent, `text` says why. 'sent': the verdict went to the session; `done` ends when the prompt is edited.
export type PermTap =
  | { how: 'memory' }
  | { how: 'refused'; text: string }
  | { how: 'no'; text: string }
  | { how: 'sent'; text: string; done: Promise<void> }

// A verdict from the chat: a tap (`message` is the message the button is on, null when the chat did not say) or a typed
// one (`typed`, it has no message). `key` names it in the claim.
export function tapPerm(router: Router, requestId: string, behavior: 'allow' | 'deny', press: { key: string } & ({ typed: true } | { message: MessageId | null })): PermTap {
  const messages = router.buttonRows
  if (!messages) return { how: 'memory' }
  const r = rowFor(router, requestId)
  if (!r) {
    // An entry whose row is over is over too: it is never answered from memory alone.
    const p = router.pending.get(requestId)
    if (!p || !linked.has(p)) return { how: 'memory' }
    router.pending.delete(requestId)
    syncPendingMarker(router, p.session.pid)
    return { how: 'no', text: OVER_TEXT }
  }
  // A row without its message was not shown yet (the send is under way): nothing is a verdict for it, and it stays live.
  if (r.b.messageId === null) return { how: 'no', text: NOT_SHOWN_TEXT }
  // A tap counts only on the message this request was shown in: both ids known, and equal.
  if (!('typed' in press) && (press.message === null || String(press.message) !== String(r.b.messageId))) return { how: 'no', text: OVER_TEXT }
  if (r.b.state === 'claimed') return { how: 'no', text: HANDLED_TEXT }
  const now = router.clock.now()
  if (expired(r, now)) {
    endRow(router, r, APPROVAL_EXPIRED_TEXT)
    return { how: 'no', text: 'Expired.' }
  }
  const refusal = permissionRefusal(behavior, r.v)
  if (refusal) return { how: 'refused', text: refusal }
  const s = sessionOf(router, r)
  if (s === 'later') return { how: 'no', text: NOT_BACK_TEXT }
  if (s === 'gone') {
    endRow(router, r, GONE_TEXT)
    return { how: 'no', text: GONE_TEXT }
  }
  let won = false
  try {
    won = messages.claim(r.b.id, `perm:${behavior}:${requestId}`, press.key, now)
  } catch (e) {
    router.logger.log(`permission tap not taken: ${errMsg(e)}`)
  }
  if (!won) return { how: 'no', text: HANDLED_TEXT }
  crashPoint('press:after-claim')
  return deliver(router, r, s, behavior, true)
}

// Sends the verdict of a claimed row to its session and ends the row. A verdict the backend did not take was not given:
// the row of a tap is live again (`revive`), the row of a cut-off tap stays claimed for the next time its session registers.
function deliver(router: Router, r: PermRow, s: Session, behavior: 'allow' | 'deny', revive: boolean): PermTap {
  const messages = router.buttonRows
  if (!messages) return { how: 'memory' }
  const now = router.clock.now()
  // Every verdict from a row passes here. While the router is locked none leaves, allow or deny, and a prompt that was
  // never shown or has expired is not answered: the row ends and the request is the desk's.
  if (router.locked || r.b.messageId === null || expired(r, now)) {
    endRow(router, r, GONE_TEXT)
    return { how: 'no', text: router.locked ? 'locked' : GONE_TEXT }
  }
  let ok = false
  try {
    ok = router.agentFor(s.key).answerPermission(s.key, r.v.requestId, behavior)
  } catch (e) {
    router.logger.log(`permission verdict not sent: ${errMsg(e)}`)
  }
  if (!ok) {
    if (revive) messages.reviveButton(r.b.id, r.v, now)
    return { how: 'no', text: NOT_BACK_TEXT }
  }
  messages.finishButton(r.b.id, behavior, now)
  const p = entryOf(router, r)
  if (p) router.pending.delete(r.v.requestId)
  syncPendingMarker(router, r.v.pid)
  router.audit.event({ event: 'permission_decision', session: s.name, behavior })
  const label = verdictLabel(behavior)
  const done = router.chat.editText(r.b.messageId, `${r.v.text}\n\n${label}`, null, 'urgent').catch(() => {})
  return { how: 'sent', text: label, done }
}

// A tap that was claimed and that the end of the router cut off: the same verdict, to the same process, once.
function repeat(router: Router, r: PermRow, s: Session): void {
  const m = /^perm:(allow|deny):([a-km-z]{5})$/.exec(r.b.claimedBy ?? '')
  const behavior = m && m[2] === r.v.requestId ? (m[1] as 'allow' | 'deny') : null
  if (behavior === null || permissionRefusal(behavior, r.v) !== null) return endRow(router, r, GONE_TEXT)
  deliver(router, r, s, behavior, false)
}

// A prompt whose message was never recorded (the router died around its send): it may or may not be in the chat, so it is
// not answered from the chat. The row ends and the owner is told once.
function endUnshown(router: Router, r: PermRow): void {
  endRow(router, r, null)
  void say(router, `[${r.v.session.name}] asked for a permission (${r.v.details.tool_name}) right before a restart. It cannot be answered here: answer it at the desk.`)
    .catch((e: unknown) => router.logger.log(`cut-off permission prompt not told: ${errMsg(e)}`))
}

// How long a typed verdict with the id of a request that is over is still taken for one (and not for a message).
const KNOWN_MS = 4 * PERMISSION_TTL_MS

// Whether a prompt with this request id was kept not long ago, whatever became of it. A typed "yes <id>" or "no <id>"
// is then about that request and never a message for a session.
export function permKnown(router: Router, requestId: string): boolean {
  const messages = router.buttonRows
  if (!messages) return false
  try {
    const now = router.clock.now()
    return messages.buttonsByRefPrefix('perm', `${requestId}-`).some((b) => now - b.createdAt < KNOWN_MS)
  } catch (e) {
    router.logger.log(`permission rows not read: ${errMsg(e)}`)
    return false
  }
}

// A session registered: the kept prompts of its process are its prompts again, and a cut-off tap for it is repeated.
export function onSessionBack(router: Router, s: Session): void {
  if (!router.buttonRows) return
  const now = router.clock.now()
  const taken = new Set([...router.pending.values()].flatMap((p) => linked.get(p) ?? []))
  for (const r of openPermRows(router)) {
    if (taken.has(r.b.id)) continue
    if (sameProcess(router, r.v) !== s) {
      // This pid is another process now: the one that asked is gone.
      if (r.v.pid !== null && s.pid === r.v.pid) endRow(router, r, GONE_TEXT)
      continue
    }
    // A prompt whose message never went out was never shown; an expired one ends at the sweep, with its edit.
    if (r.b.messageId === null) endUnshown(router, r)
    else if (expired(r, now)) continue
    else if (r.b.state === 'claimed') repeat(router, r, s)
    else if (!router.pending.has(r.v.requestId)) restore(router, r, s)
  }
}

// The kept prompts no entry stands for (their session is not back): one that has expired says so, and one whose process
// is gone says to look at the desk. Called at the sweeps.
export function sweepPermRows(router: Router): void {
  if (!router.buttonRows) return
  const now = router.clock.now()
  const taken = new Set([...router.pending.values()].flatMap((p) => linked.get(p) ?? []))
  for (const r of openPermRows(router)) {
    if (taken.has(r.b.id)) continue
    if (expired(r, now)) endRow(router, r, r.b.state === 'claimed' ? GONE_TEXT : APPROVAL_EXPIRED_TEXT)
    else if (sameProcess(router, r.v) === null && !processLives(router, r.v)) endRow(router, r, GONE_TEXT)
  }
}

// The terminal answered a prompt that no entry stands for: one whose session has not registered again, or one whose tap
// was claimed and cut off. Its row ends and its message says so: an answer at the desk wins over a verdict not yet given.
export function deskAnsweredRow(router: Router, pid: number, tool: string, key: CallKey, note: string): boolean {
  if (!router.buttonRows) return false
  const taken = new Set([...router.pending.values()].flatMap((p) => linked.get(p) ?? []))
  const rows = openPermRows(router).filter((r) => !taken.has(r.b.id) && r.v.pid === pid && router.platform.processStart(pid) === r.v.start)
  const id = answeredAtDesk(rows.map((r) => ({ id: String(r.b.id), tool_name: r.v.details.tool_name, input_preview: r.v.details.input_preview })), { tool_name: tool, key })
  const r = rows.find((x) => String(x.b.id) === id)
  if (!r) return false
  endRow(router, r, note)
  return true
}

// ---------- questions and plan approvals ----------

// The message of an ask and its text, kept so that the next start can say where the question went.
export function keepAsk(router: Router, a: PendingAsk): void {
  const rows = rowsOf(router, 'ask')
  const messageId = lastMessageId(a)
  if (!rows || messageId === undefined) return
  const dm = router.chat.isDm?.(messageId) === true
  const kept = { v: { text: a.text }, shown: [] }
  if (rows.state(a.id) === 'live') rows.update(a.id, kept)
  else rows.put(a.id, kept, Math.max(1, a.createdAt + ASK_TTL_MS - router.clock.now()), { messageId, dm })
  rows.place(a.id, { messageId, dm })
}

export function endAskRow(router: Router, id: string): void {
  dropShown(router, 'ask', id)
}

// At start, before any session is back. Every question and plan approval of the last run is over: its message says so
// and loses its buttons. A permission prompt stays when its process still runs and it has not expired; its marker file is
// written again (the start removed the markers of the last run). Returns the number of messages that were edited.
export async function settleOrphans(router: Router): Promise<number> {
  const messages = router.buttonRows
  if (!messages) return 0
  const edits: Promise<void>[] = []
  const now = router.clock.now()
  try {
    for (const b of messages.liveButtons('ask')) {
      // Only what the last run left: a question of this run has its ask in memory.
      if (router.asks.has(b.ref)) continue
      messages.voidButton(b.id, now)
      const text = (b.payload as { v?: { text?: unknown } } | null)?.v?.text
      if (b.messageId !== null) edits.push(router.chat.editRows(b.messageId, `${typeof text === 'string' && text !== '' ? `${text}\n\n` : ''}${QUESTION_AT_DESK_TEXT}`, [], 'urgent'))
    }
  } catch (e) {
    router.logger.log(`questions of the last run not settled: ${errMsg(e)}`)
  }
  const ended = (r: PermRow, note: string | null): void => {
    endRow(router, r, null)
    if (note !== null && r.b.messageId !== null) edits.push(router.chat.editText(r.b.messageId, `${r.v.text}\n\n${note}`, null, 'urgent'))
  }
  const taken = new Set([...router.pending.values()].flatMap((p) => linked.get(p) ?? []))
  for (const r of openPermRows(router)) {
    if (taken.has(r.b.id)) continue
    if (r.b.messageId === null) endUnshown(router, r)
    else if (expired(r, now)) ended(r, r.b.state === 'claimed' ? GONE_TEXT : APPROVAL_EXPIRED_TEXT)
    else if (!processLives(router, r.v)) ended(r, GONE_TEXT)
    else if (r.b.state === 'live' && r.v.pid !== null) {
      try {
        setPendingMarker(r.v.pid)
      } catch (e) {
        router.logger.log(`pending marker not written: ${errMsg(e)}`)
      }
    }
  }
  const results = await Promise.allSettled(edits)
  for (const x of results) if (x.status === 'rejected') router.logger.log(`prompt of the last run not edited: ${errMsg(x.reason)}`)
  return edits.length
}
