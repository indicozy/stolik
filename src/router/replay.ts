// What a start does with the messages the last run left open (config inbox "on"). They are claimed before the chat is
// connected, so an update that the chat app sends again is not handled twice, and they take the same queue per conversation
// as new messages, so a new message does not overtake an older one.
//  - Nothing outside the router had begun: the message is handled from the start.
//  - It was being given to a session: that session gets it again, marked as a possible repeat.
//  - Its session was starting: it is given to that session when it registers.
//  - Something had begun that must not run twice, or it is over 10 minutes old: the owner is told, nothing is sent.
import { wasCutOffTap } from './buttons.ts'
import type { AlbumItem, Inbound } from '../brain/chat-types.ts'
import type { InboxRow, SessionRef } from '../brain/messages-types.ts'
import type { Session } from '../brain/sessions.ts'
import { isOwnerUser } from '../brain/approvals.ts'
import { AUTO_DELIVER_MS } from '../brain/inbox.ts'
import type { ButtonRow, MessagesStore, WaitReason } from '../brain/messages-types.ts'
import { newTraceId, runTraced } from '../brain/observe.ts'
import { basename } from 'node:path'
import type { Router } from './core.ts'
import { keptLine, prepare, send } from './deliver.ts'
import { findSession, inboundOf, rightsFit, wake } from './dispatch.ts'
import { WAIT_LOCKED, WAIT_NOT_CONNECTED, lockMarked } from './intake.ts'
import { keepRow } from './keep.ts'
import { errMsg } from './log.ts'
import { onInbound } from './handlers/inbound.ts'
import { askOwner, offerRoute } from './handlers/late.ts'
import { openInbound, settle, settleNotDelivered } from './outcome.ts'
import { spawnFor } from './spawn.ts'
import { say, sayMustSee } from './send.ts'
import { LOCK_TEXT, SPAWN_TIMEOUT_MS } from './shared.ts'
import { hasDeliverableBody, SPAWN_FLUSH_DELAY_MS } from './state.ts'
import { inboundTarget } from './topics.ts'
import type { TraceSink } from './traced-chat.ts'

// Sessions that outlived the router connect again within this time (a channel tries at least every 15 s); before it a
// message would find no session.
export const SESSIONS_BACK_MS = 16_000
// How long a message waits for the one session it was being given to.
export const SAME_SESSION_MS = 60_000
const LOOK_EVERY_MS = 500

// 'late': the owner pressed a button of the notice (handlers/late.ts), so the message goes on from where it waits.
// `id` of an 'again' job: the row of a kept message that goes on from the start (goOnAgain).
type Job = { how: 'again'; id?: number } | { how: 'repeat'; row: InboxRow } | { how: 'late'; row: InboxRow; afterRestart?: boolean } | { how: 'awaited'; row: InboxRow }
// awaiting: the start token of each message that waits for its start, with the start's rights. arrived: the sessions that
// registered with those tokens, since the restart.
// gap: another version of stolik ran in between. telling: the rows whose notice is being sent, so one row never gets two.
type State = { jobs: Map<Inbound, Job>; awaiting: Map<string, SessionRef['start']>; arrived: Map<string, Session>; startedAt: number; gap: boolean; telling: Set<number> }
const states = new WeakMap<Router, State>()

// The notices say what happened; the buttons under them say what to do.
const INTERRUPTED = 'A restart cut this off. It may or may not have run. Use a button below to run it again, or drop it.'
const STALE = 'This was not delivered before the restart, and it is more than 10 minutes old. Use a button below to send it, or drop it.'
const MAYBE_LATE = 'A restart cut off the delivery of this, and it is more than 10 minutes old. It may have arrived. Use a button below to send it, or drop it.'
const GONE_WAITED = 'The session this was waiting for went away before the message reached it. Use a button below to send it, or drop it.'
const NOT_STARTED = 'The session that was starting for this did not connect after the restart. Use a button below to retry, or drop it.'
const NOT_BACK = 'The session this was going to did not come back after the restart. It may have arrived there. Use a button below to send it, or drop it.'

const NOT_ASKED = 'A restart dropped this while it waited. Nothing was sent. Use a button below to send it, or drop it.'
const GAP = 'Another version of stolik ran in between. Nothing was sent by itself. Use a button below to send it, or drop it.'
const GAP_MAYBE = 'Another version of stolik ran in between. This may have arrived already. Use a button below to send it, or drop it.'
const GAP_SUMMARY = 'Another version of stolik ran in between and did not write its messages. The ones listed below were not sent by themselves.'

// A trace has its row within this long before it (same message id, any chat). An older row with the same number is another message.
const ROW_WINDOW_MS = 60 * 60_000

// A gap: another version of stolik handled a message since the open ones came in, and wrote no row for it. Only the open
// messages that would still go on by themselves count, so a start that already told the owner does not keep saying it.
export function gapDetected(messages: MessagesStore, traces: TraceSink | null, now: number): boolean {
  if (!traces) return false
  const young = messages.open().filter((r) => r.kind !== 'press' && !(r.state === 'waiting' && r.askedAt !== null) && (r.lateOk || now - r.receivedAt < AUTO_DELIVER_MS))
  if (young.length === 0) return false
  const since = Math.min(...young.map((r) => r.receivedAt))
  return traces.inboundTracesSince(since).some((t) => !messages.hasRowIn(t.messageId, t.at - ROW_WINDOW_MS, t.at))
}

// What the owner is told about a message that does not go on by itself.
function whyOf(row: InboxRow, gap: boolean): string {
  if (row.reason === 'stale') {
    if (gap) return row.isRepeat ? GAP_MAYBE : GAP
    return row.isRepeat ? MAYBE_LATE : STALE
  }
  if (row.reason === 'starting' || row.reason === 'start-failed') return NOT_STARTED
  if (row.reason === 'not-connected') return NOT_BACK
  return row.reason === 'interrupted' || row.kind === 'press' ? INTERRUPTED : NOT_ASKED
}

// Mode "keep": the waits the dispatcher ends (dispatch.ts). Their rows go on by themselves, and the owner is asked only
// after 10 minutes, so a start says nothing about them.
const DISPATCHED: ReadonlySet<WaitReason> = new Set<WaitReason>(['not-connected', 'backend-down', 'locked', 'rate-limit', 'quota'])

// Puts a held message of the last run back into the router's holds, in the name of the addon that held it (kept with the
// row's wait). False when the row does not say enough: the owner is then asked, as for any message a restart dropped.
function restoreHold(router: Router, messages: MessagesStore, row: InboxRow): boolean {
  const addon = messages.waits(row.id).filter((w) => w.reason === 'held' && w.endedAt === null).at(-1)?.detail
  if (!addon || row.prepared === null || row.target === null || row.target.key === null || 'pressId' in row.payload) return false
  const m = inboundOf(row)
  openInbound(m)
  router.holds.put({ sessionKey: row.target.key as Session['key'], m, p: row.prepared, addon, heldAt: row.updatedAt, ref: row.target }, true)
  return true
}

// Claims the open messages and puts the ones to handle into the chat's queue. Called before the chat connects.
export function replayAtStart(router: Router): void {
  const intake = router.intake
  if (!intake?.replays) return
  // Worked out before the rows are claimed: a gap keeps the open messages from going on by themselves.
  const gap = gapDetected(intake.messages, router.traces, router.clock.now())
  const state: State = { jobs: new Map(), awaiting: new Map(), arrived: new Map(), startedAt: router.clock.now(), gap, telling: new Set() }
  states.set(router, state)
  // A late button taken before the restart is over: its message is handled by the rows below or left to the owner.
  const now = router.clock.now()
  for (const b of intake.messages.claimedButtons()) {
    if (b.kind === 'late') intake.messages.finishButton(b.id, 'interrupted', now)
  }
  const tell: InboxRow[] = []
  const again: InboxRow[] = []
  const queue: Array<{ id: number; m: Inbound; job: Job }> = []
  for (const { row, action } of intake.recover(gap)) {
    // A row the owner sent on before the restart keeps its rights and its folder: it goes on as a late message.
    if (action === 'replay' && row.lateOk && row.target !== null) queue.push({ id: row.id, m: inboundOf(row), job: { how: 'late', row, afterRestart: true } })
    else if (action === 'replay') again.push(row)
    else if (action === 'redeliver-labelled') queue.push({ id: row.id, m: inboundOf(row), job: { how: 'repeat', row } })
    // A message that waits for its start keeps its place in the queue, with the other messages of the chat.
    else if (row.reason === 'starting' && row.spawnToken !== null) queue.push({ id: row.id, m: inboundOf(row), job: { how: 'awaited', row } })
    // In mode "keep" a message that waits for its session goes on when the session registers (dispatch.ts): the owner is
    // asked only when it has waited for 10 minutes (sweepWaiting).
    else if (intake.keeps && row.reason !== null && DISPATCHED.has(row.reason)) continue
    // A hold of an addon is read back: its addon releases or drops it, as before the restart.
    else if (intake.keeps && row.reason === 'held' && restoreHold(router, intake.messages, row)) continue
    else if (row.askedAt === null) tell.push(row)
  }
  for (const { id, m } of joinAlbums(again)) queue.push({ id, m, job: { how: 'again' } })
  queue.sort((a, b) => a.id - b.id)
  for (const { m, job } of queue) {
    state.jobs.set(m, job)
    if (job.how === 'awaited') {
      const token = job.row.spawnToken ?? ''
      if (!state.awaiting.has(token) || job.row.target?.start) state.awaiting.set(token, job.row.target?.start)
    }
    router.chat.requeue?.(m)
  }
  // The cut-off files of one album are one message: one notice for it.
  const told = joinTold(intake.messages, tell, now)
  if (gap) {
    router.logger.log(`another version of stolik ran in between: ${told.length} open message(s) not sent by themselves`)
    if (told.length > 0) void say(router, GAP_SUMMARY)
  }
  // A message that waits for its start is handled by its own job, when the chat's queue reaches it. Its wait ends at the start's timeout.
  // Mode "keep": nothing is asked while the router is locked. The sweeps ask once it is unlocked (askAgain).
  if (!(intake.keeps && router.locked)) for (const row of told) void tellOwner(router, row, keptWords(intake.messages, row) ?? whyOf(row, gap))
  const awaited = queue.filter((q) => q.job.how === 'awaited').length
  if (queue.length + told.length > 0) {
    router.logger.log(`after the restart: ${queue.length} message(s) handled again, ${awaited} waiting for a start, ${told.length} left to the owner`)
  }
}

// The rows of one album that are told to the owner become one row: the first leads with the whole album, and the others end
// in it. Only messages that have no target and no step are joined: a row that has gone on is left as it is. Returns the rows to tell.
function joinTold(messages: MessagesStore, rows: InboxRow[], now: number): InboxRow[] {
  const groups = new Map<string, InboxRow[]>()
  const out: InboxRow[] = []
  for (const row of rows) {
    const key = row.albumKey
    if (key === null || row.kind === 'press' || row.target !== null || row.step !== null) {
      out.push(row)
      continue
    }
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  for (const group of groups.values()) {
    const [lead] = group
    if (!lead) continue
    const [joined] = joinAlbums(group)
    if (!joined) continue
    messages.patch(lead.id, { payload: joined.m }, now)
    for (const other of group.slice(1)) messages.apply(other.id, { event: { t: 'merge', into: lead.id } }, now)
    out.push(messages.get(lead.id) ?? lead)
  }
  return out
}

// The handler of every message from the chat: a message of the last run goes on where it may, a new one is just handled.
export async function handleOrReplay(router: Router, m: Inbound): Promise<void> {
  const state = states.get(router)
  const job = state?.jobs.get(m)
  if (!state || !job) return onInbound(router, m)
  state.jobs.delete(m)
  if (job.how === 'repeat') return giveAgain(router, m, job.row).catch((e: unknown) => jobFailed(router, m, e))
  if (job.how === 'awaited') return awaitStart(router, state, m, job.row).catch((e: unknown) => jobFailed(router, m, e))
  if (job.how === 'late') {
    // The owner has pressed the button already: the wait for the sessions is not needed, unless the restart put it back.
    if (job.afterRestart) await until(router, () => router.clock.now() - state.startedAt >= SESSIONS_BACK_MS)
    return goLate(router, m, job.row).catch((e: unknown) => {
      router.logger.log(`late message not sent: ${errMsg(e)}`)
      // The router's finally settles the row, so the owner is told under the message.
      return sayMustSee(router, `This could not be sent on: ${errMsg(e)}. Send it again.`, m.messageId, inboundTarget(router, m))
    })
  }
  await until(router, () => router.clock.now() - state.startedAt >= SESSIONS_BACK_MS)
  if (job.how !== 'again' || job.id === undefined) return onInbound(router, m, { replay: true })
  // A kept message that goes on: the ones that waited behind it are looked for when it is done.
  try {
    await onInbound(router, m, { replay: true })
  } finally {
    void wake(router, { reason: 'rate-limit' }).catch((e: unknown) => router.logger.log(`kept messages not woken: ${errMsg(e)}`))
  }
}

// Mode "keep": a message that was kept before it was routed (the lock, the rate limit) goes on from the start, through
// the queue of its conversation. It is not counted by the rate limit again.
export function goOnAgain(router: Router, row: InboxRow): void {
  let state = states.get(router)
  if (!state) {
    // No sessions are awaited: the router has been running.
    state = { jobs: new Map(), awaiting: new Map(), arrived: new Map(), startedAt: router.clock.now() - SESSIONS_BACK_MS, gap: false, telling: new Set() }
    states.set(router, state)
  }
  const m = inboundOf(row)
  state.jobs.set(m, { how: 'again', id: row.id })
  router.chat.requeue?.(m)
}

// Mode "keep": whether a kept message older than the row `own` has been put back into the queue and is not handled yet. A
// new message that the queue already held would pass it, so it waits behind it (handlers/inbound.ts).
export function olderGoesOn(router: Router, own: number | null): boolean {
  const state = states.get(router)
  if (!state || own === null) return false
  for (const job of state.jobs.values()) if (job.how === 'again' && job.id !== undefined && job.id < own) return true
  return false
}

// Called when the owner pressed Send now or Run again on the notice of a message: the message goes on through the chat's queue.
export function goOnLate(router: Router, row: InboxRow): void {
  let state = states.get(router)
  if (!state) {
    state = { jobs: new Map(), awaiting: new Map(), arrived: new Map(), startedAt: router.clock.now(), gap: false, telling: new Set() }
    states.set(router, state)
  }
  const m = inboundOf(row)
  state.jobs.set(m, { how: 'late', row })
  router.chat.requeue?.(m)
}

export { inboundOf }

const GONE_START = "The session this was for is gone, and I don't know which rights it had. Send it again to start a new one."
const OTHER_RIGHTS = 'The session this was for has other rights than the message was meant for, so it is not sent. Send it again to start a new one.'
const OTHER_STARTING = 'Another session is starting in this folder with other rights. Send it again when it is ready.'

// Mode "keep": the owner's "send now" stays on the row, so it goes on as soon as its session can take it, however late.
const HOWEVER_LATE = 'It goes however late that is. Drop it below if it should not.'

// Mode "keep": a message the owner sent on, and that cannot go on now, waits for its session again, with its buttons.
async function keepLate(router: Router, m: Inbound, row: InboxRow, target: SessionRef, text: string): Promise<void> {
  settle(router, m, 'queued', { session: target.name, reason: WAIT_NOT_CONNECTED, target })
  const now = router.intake?.messages.get(row.id) ?? row
  await askOwner(router, now, m, text)
}

// A message the owner sent on from a button. It goes to the session it was being given to, else to a start of its own.
// An error is thrown to the caller, which logs it and tells the owner under the message.
async function goLate(router: Router, m: Inbound, row: InboxRow): Promise<void> {
  const fresh = router.intake?.messages.get(row.id) ?? row
  const target = fresh.target
  // The reason is read from the row before the tap: the tap's send-now has cleared it in the store.
  if (row.reason === 'interrupted' || !target) return onInbound(router, m, { replay: true })
  const s = findSession(router, target)
  // Mode "keep" never refuses for a reason that can end: the message waits for its session again, with its buttons.
  const keeps = router.intake?.keeps === true
  // A message that was meant for a session's rights goes to that session only when the rights fit.
  if (s && rightsFit(s, target)) return give(router, s, m, fresh, fresh.isRepeat)
  openInbound(m)
  if (keeps) return goLateKept(router, m, row, fresh, target, s)
  if (s) return refuse(router, m, 'other rights', OTHER_RIGHTS)
  if (await refusedNow(router, m)) return
  // The rights are never guessed: a row without them, or for a profile that is gone, starts nothing.
  const start = target.start
  if (!start || !router.profiles.profiles.get(start.profile)) return refuse(router, m, 'start unknown', GONE_START)
  const p = fresh.prepared ?? (await prepare(router, m, m.text))
  if (!p) return settleNotDelivered(router, m)
  // Asked again: the download and the transcription take time, and the router may have been locked meanwhile.
  if (await refusedNow(router, m)) return
  // Checked after the last await, so a start queued while the message was waiting is seen here. A start queued for the
  // folder joins only when it has the same rights.
  const queued = router.spawns.get(target.cwd)
  if (queued && (queued.profile !== start.profile || queued.spec.readOnly !== start.readOnly)) return refuse(router, m, 'other start', OTHER_STARTING)
  await spawnFor(router, basename(target.cwd), target.cwd, m, p.body, p, { profile: start.profile, readOnly: start.readOnly }, { repeat: fresh.isRepeat })
}

// Mode "keep": the same message, when no session with its rights can take it now. Nothing is refused and nothing is guessed.
//  - Its start had failed (Retry): the start is made again with the rights of the row. A start that is refused again asks
//    again (spawn.ts).
//  - Its session is there with other or unknown rights, or a start with other rights is on its way: the owner gets the
//    route buttons and picks the session.
//  - Its session is away: with known rights it is started again, as without the mode; else the message waits for it,
//    however late, with its buttons.
async function goLateKept(router: Router, m: Inbound, row: InboxRow, fresh: InboxRow, target: SessionRef, s: Session | null): Promise<void> {
  if (await refusedNow(router, m)) return
  const retry = row.reason === 'start-failed'
  const start = target.start
  const known = start !== undefined && (retry || router.profiles.profiles.get(start.profile) !== undefined)
  if (s === null && !known) return keepLate(router, m, fresh, target, `${keptLine(target)} ${HOWEVER_LATE}`)
  const p = fresh.prepared ?? (await prepare(router, m, m.text))
  if (!p) return settleNotDelivered(router, m)
  if (await refusedNow(router, m)) return
  const queued = router.spawns.get(target.cwd)
  const otherStart = queued !== undefined && start !== undefined && (queued.profile !== start.profile || queued.spec.readOnly !== start.readOnly)
  if (s !== null || !start || otherStart) return offerRoute(router, fresh, m, p)
  await spawnFor(router, basename(target.cwd), target.cwd, m, p.body, p, { profile: start.profile, readOnly: start.readOnly }, { repeat: fresh.isRepeat })
}

// The message is refused for `reason`, and the owner is told under it.
async function refuse(router: Router, m: Inbound, reason: string, text: string): Promise<void> {
  settle(router, m, 'refused', { reason })
  await say(router, text, m.messageId, inboundTarget(router, m))
}

async function giveAgain(router: Router, m: Inbound, row: InboxRow): Promise<void> {
  const from = router.clock.now()
  let s = row.target ? findSession(router, row.target) : null
  await until(router, () => {
    const t = row.target
    s = t ? findSession(router, t) : null
    // A session whose rights do not fit is not the one back: the owner is asked.
    if (s && t && !rightsFit(s, t)) s = null
    return s !== null || router.clock.now() - from >= SAME_SESSION_MS
  })
  if (s === null) {
    router.intake?.noteWait(row.id, 'not-connected')
    return tellOwner(router, row, NOT_BACK)
  }
  await pause(router, SPAWN_FLUSH_DELAY_MS)
  await give(router, s, m, row, true)
}

async function give(router: Router, s: Session, m: Inbound, row: InboxRow, repeat: boolean): Promise<void> {
  openInbound(m)
  if (await refusedNow(router, m)) return
  if (m.kind === 'text' && !hasDeliverableBody({ content: m.text, prepared: row.prepared ?? undefined })) {
    return settle(router, m, 'command', { session: s.name, reason: 'session started' })
  }
  const p = row.prepared ?? (await prepare(router, m, m.text))
  if (!p) return settleNotDelivered(router, m)
  // Asked again: the download and the transcription take time, and the router may have been locked meanwhile.
  if (await refusedNow(router, m)) return
  await send(router, s, m, p, { bypassGate: repeat, repeat })
}

// The checks every new message passes (handlers/inbound.ts), for a message that goes to a session without passing there.
async function refusedNow(router: Router, m: Inbound): Promise<boolean> {
  if (!isOwnerUser(m.fromId, router.ownerId)) {
    settle(router, m, 'dropped', { reason: 'not_owner' })
    return true
  }
  if (!router.locked) return false
  // Mode "keep": a lock is never passed, and the message is not lost to it. It waits for the unlock; a message that has
  // its session already waits for that session, which gets nothing while the lock holds.
  const intake = router.intake
  const row = intake?.keeps ? intake.messages.get(intake.rowOf(m.intakeKeys ?? []) ?? -1) : null
  // A routed row cannot wait for the lock by the state rules: it waits for its session.
  const target = row?.state === 'routed' ? row.target : null
  if (target ? keepRow(router, m, WAIT_NOT_CONNECTED, { session: target.name, target }) : keepRow(router, m, WAIT_LOCKED)) {
    await say(router, LOCK_TEXT, m.messageId, inboundTarget(router, m))
    return true
  }
  settle(router, m, 'refused', { reason: 'locked' })
  await sayMustSee(router, LOCK_TEXT, m.messageId, inboundTarget(router, m))
  return true
}

// A session registered with a start's token. True when messages of the last run wait for that start: the session is marked
// as the start's and kept in `arrived`, and the waiting messages go on in their own jobs (awaitStart).
export function claimAwaited(router: Router, s: Session, token: string | null): boolean {
  const state = states.get(router)
  if (!state || token === null || !state.awaiting.has(token)) return false
  // A second registration with the token does not take the place of a session that is still connected: that one got the messages.
  const held = state.arrived.get(token)
  if (held && held !== s && router.agentFor(held.key).isConnected(held.key)) return false
  s.spawned = true
  s.backendKey = token
  const start = state.awaiting.get(token)
  if (start) s.startedWith = start
  state.arrived.set(token, s)
  return true
}

// The job of a message that waited for its start. It goes on once the session of the start has registered. A start that
// does not register within SPAWN_TIMEOUT_MS of the restart is said to the owner, and the row stays open.
async function awaitStart(router: Router, state: State, m: Inbound, row: InboxRow): Promise<void> {
  const token = row.spawnToken ?? ''
  await until(router, () => state.arrived.has(token) || router.clock.now() - state.startedAt >= SPAWN_TIMEOUT_MS)
  const s = state.arrived.get(token)
  if (!s) {
    router.intake?.noteWait(row.id, 'start-failed')
    return tellOwner(router, row, NOT_STARTED)
  }
  await pause(router, SPAWN_FLUSH_DELAY_MS)
  // The session may have gone away between its registration and the hand-over: the owner is told, and nothing is lost.
  if (!router.agentFor(s.key).isConnected(s.key)) {
    router.intake?.noteWait(row.id, 'not-connected')
    return tellOwner(router, row, GONE_WAITED)
  }
  await give(router, s, m, row, row.isRepeat)
}

// An error in an awaited or repeat job is logged and said under its message, as a late message's is.
function jobFailed(router: Router, m: Inbound, e: unknown): Promise<void> {
  router.logger.log(`message not sent after the restart: ${errMsg(e)}`)
  return sayMustSee(router, `This could not be sent on: ${errMsg(e)}. Send it again.`, m.messageId, inboundTarget(router, m))
}

// The row counts as asked once the message is out, so a restart in between tells the owner again rather than never.
async function tellOwner(router: Router, row: InboxRow, text: string): Promise<void> {
  const state = states.get(router)
  if (state?.telling.has(row.id)) return
  state?.telling.add(row.id)
  try {
    if ('pressId' in row.payload) {
      // A tap that claimed a durable button gets its own line, with Do it again (buttons.ts).
      if (wasCutOffTap(router, row.payload.pressId)) return
      await say(router, 'A restart cut off a button you tapped. Tap it again if nothing happened.')
      return
    }
    await askOwner(router, row, inboundOf(row), text)
  } finally {
    state?.telling.delete(row.id)
  }
}

// The reasons of a notice that did not go out at the start: it is asked again at the sweeps, until it is out.
const ASK_AGAIN: ReadonlySet<WaitReason> = new Set(['stale', 'interrupted', 'start-failed', 'not-connected', 'transcription-failed', 'download-failed'])

// Whether a waiting row is one only a tap can end and so must have a question: the reasons above, and an edit that waits
// for the owner's choice (a message that waits for a choice has its route buttons instead).
function needsQuestion(row: InboxRow): boolean {
  if (row.reason === null) return false
  return ASK_AGAIN.has(row.reason) || (row.reason === 'needs-choice' && row.kind === 'edit')
}

// The words of the question a row was first asked with, kept with its wait (keepFailed, applyEdit). Null when none is kept:
// then the words of a start apply (whyOf).
function keptWords(messages: MessagesStore, row: InboxRow): string | null {
  if (row.reason !== 'start-failed' && row.reason !== 'transcription-failed' && row.reason !== 'download-failed' && row.reason !== 'needs-choice') return null
  const open = messages.waits(row.id).filter((w) => w.reason === row.reason).at(-1)
  const words = open?.detail ?? null
  // A detail that is a name and not a sentence (an older row) is not a question.
  return words !== null && /\s/.test(words.trim()) ? words : null
}

// Called at every sweep. An open message whose notice did not go out is asked again. A row with a live late button is not.
// A failure on one row is logged and the others go on.
export function askAgain(router: Router): void {
  const state = states.get(router)
  const intake = router.intake
  if (!state || !intake?.replays) return
  // Mode "keep": no buttons while the router is locked.
  if (intake.keeps && router.locked) return
  let live: ButtonRow[]
  try {
    live = intake.messages.liveButtons('late')
  } catch (e) {
    router.logger.log(`late buttons not read for asking again: ${errMsg(e)}`)
    return
  }
  for (const row of intake.messages.open()) {
    if (row.state !== 'waiting' || row.askedAt !== null || row.reason === null || !needsQuestion(row)) continue
    // Still in its first handling: its own question is on the way.
    if (intake.busy(row.id)) continue
    // Mode "keep": the sweep of the dispatcher asks about these, after 10 minutes (sweepWaiting).
    if (intake.keeps && DISPATCHED.has(row.reason)) continue
    if (live.some((b) => b.inboxId === row.id)) continue
    tellOwner(router, row, keptWords(intake.messages, row) ?? whyOf(row, state.gap)).catch((e: unknown) => router.logger.log(`notice not asked again: ${errMsg(e)}`))
  }
}

// The files of one album came as several updates: they are one message again.
function joinAlbums(rows: InboxRow[]): Array<{ id: number; m: Inbound }> {
  const out: Array<{ id: number; m: Inbound }> = []
  const leads = new Map<string, Inbound>()
  for (const row of rows) {
    const m = inboundOf(row)
    const lead = row.albumKey === null ? undefined : leads.get(row.albumKey)
    if (!lead) {
      if (row.albumKey !== null) {
        m.album = m.album ?? [albumItem(m)]
        leads.set(row.albumKey, m)
      }
      out.push({ id: row.id, m })
      continue
    }
    lead.intakeKeys?.push(row.intakeKey)
    if (lockMarked([lead, m])) lead.lockedIn = true
    if (lead.text === '') lead.text = m.text
    if (!lead.album?.some((i) => i.messageId === m.messageId)) lead.album?.push(albumItem(m))
  }
  return out
}

function albumItem(m: Inbound): AlbumItem {
  return { messageId: m.messageId, kind: m.kind as AlbumItem['kind'], fileRef: m.fileRef, fileName: m.fileName, fileSize: m.fileSize }
}

function pause(router: Router, ms: number): Promise<void> {
  return new Promise((done) => router.clock.setTimer(done, ms))
}

async function until(router: Router, ready: () => boolean): Promise<void> {
  while (!ready()) await pause(router, LOOK_EVERY_MS)
}
