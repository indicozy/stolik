// The dispatcher of mode "keep" (config inbox): a message whose session cannot take it now waits in the message store, and
// goes on when the session can take it. One place decides which session a kept message may go to, and in which order.
//  - A row goes only to the session its target names (findSession), with the rights it was meant for (rightsFit).
//  - Rows of one session are handed over in id order, one after the other, by one run per session at a time.
//  - Within 10 minutes of its receipt a row goes by itself. After that the owner is asked once (Send now / Drop).
// A row has one owner: wake takes only rows that wait for a reason in WAKES. A row that waits for its start belongs to the
// start's queue (spawn.ts) or, after a restart, to its job in replay.ts.
import { createHash } from 'node:crypto'
import { lockMarked } from './intake.ts'
import type { Inbound } from '../brain/chat-types.ts'
import { isOwnerUser } from '../brain/approvals.ts'
import { AUTO_DELIVER_MS, mayAutoDeliver } from '../brain/inbox.ts'
import type { ButtonRow, InboxRow, MessagesStore, SessionRef, WaitReason } from '../brain/messages-types.ts'
import { runTraced } from '../brain/observe.ts'
import { sayMustSee } from './send.ts'
import { inboundTarget } from './topics.ts'
import type { Session } from '../brain/sessions.ts'
import type { Router } from './core.ts'
import { prepare, send } from './deliver.ts'
import type { Prepared } from './shared.ts'
import { askOwner } from './handlers/late.ts'
import { quotaBlock } from './handlers/route.ts'
import { goOnAgain, goOnLate } from './replay.ts'
import { errMsg } from './log.ts'
import { flowOf, openInbound } from './outcome.ts'

// The reasons wake ends: the session can take the message again. (Step 6c adds the lock and the rate limit, which end
// without a session; they come in through `why.reason`.)
const WAKES: ReadonlySet<WaitReason> = new Set<WaitReason>(['not-connected', 'backend-down'])
// The reasons the system can end by itself. A newer message for the same session waits behind a row with one of them.
const ENDS_BY_ITSELF: ReadonlySet<WaitReason> = new Set<WaitReason>(['starting', 'not-connected', 'backend-down'])
// The reasons the sweep asks the owner about after 10 minutes. The others have their own question (a choice, a hold, a
// failure, a restart) or their own timeout (a start).
// A message that came in while locked is not among them: it is asked about after the unlock, whatever its age (askLocked).
const SWEEP_ASKS: ReadonlySet<WaitReason> = new Set<WaitReason>(['not-connected', 'backend-down', 'rate-limit', 'quota'])

// running: the sessions a wake run is handing rows to. expecting: the start token of a session that registered and whose
// start queue is not flushed yet. asking: the rows whose 10-minute question is being sent, so one row never gets two.
// quotaAskedAt: when the quota was last asked for the messages that wait for it.
type State = { running: Set<Session>; expecting: WeakMap<Session, string>; asking: Set<number>; quotaAskedAt: number }
const states = new WeakMap<Router, State>()

function stateOf(router: Router): State {
  let st = states.get(router)
  if (!st) {
    st = { running: new Set(), expecting: new WeakMap(), asking: new Set(), quotaAskedAt: 0 }
    states.set(router, st)
  }
  return st
}

// Whether a session can take a message now: it has a channel, it is not being closed, and its backend says connected.
// Every path of mode "keep" asks only this function (step 8 replaces it by the session's own answer).
export function canReceiveNow(router: Router, s: Session): boolean {
  return s.hasChannel && !router.closing.has(s.key) && router.agentFor(s.key).isConnected(s.key)
}

// The connected session a message was being given to: the same process in the same folder, else the same start, else the
// same backend session in the folder. Never the only session of the folder: another session there is not the target.
export function findSession(router: Router, t: SessionRef): Session | null {
  const up = router.registry.list().filter((s) => s.agent === t.agent && router.agentFor(s.key).isConnected(s.key))
  const same = up.find((s) => String(s.key) === t.key && s.cwd === t.cwd) ?? up.find((s) => t.spawnToken !== null && s.backendKey === t.spawnToken)
  if (same) return same
  if (t.backendSessionId === null) return null
  return up.find((s) => s.cwd === t.cwd && s.backendSessionId === t.backendSessionId) ?? null
}

// Whether a message that was meant for `t` may go to the session `s`, by the rights each one has.
// A session matched by its process (a process key with a start time in the folder, or the start's spawn token) is the same
// process: it fits unless both rights are known and differ. Any other match (a folder key, a key without a start time, or
// the backend session) may be another process that was resumed with other rights: it fits only when both rights are known
// and equal.
export function rightsFit(s: Session, t: SessionRef): boolean {
  const byProcess = s.pid !== null && s.start !== '' && String(s.key) === t.key && s.cwd === t.cwd
  const sameProcess = byProcess || (t.spawnToken !== null && s.backendKey === t.spawnToken)
  if (sameProcess) return s.startedWith === undefined || t.start === undefined || sameStart(s.startedWith, t.start)
  return s.startedWith !== undefined && t.start !== undefined && sameStart(s.startedWith, t.start)
}

// The session has the rights a start was made with.
function sameStart(have: Session['startedWith'], want: NonNullable<SessionRef['start']>): boolean {
  return have !== undefined && have.profile === want.profile && have.readOnly === want.readOnly
}

// The message of a row, as the chat gave it. A new object each time: its outcome is noted under the row's key.
export function inboundOf(row: InboxRow): Inbound {
  return { ...(row.payload as Inbound), intakeKeys: [row.intakeKey] }
}

// The row is for this session: its target names it, and the rights fit.
function isFor(router: Router, row: InboxRow, s: Session): boolean {
  return row.target !== null && findSession(router, row.target) === s && rightsFit(s, row.target)
}

// The row waits for the start that this session came from.
function startsAs(st: State, row: InboxRow, s: Session): boolean {
  if (row.reason !== 'starting' || row.spawnToken === null) return false
  return row.spawnToken === s.backendKey || row.spawnToken === st.expecting.get(s)
}

// An older row that must reach the session first: it waits for something the system ends by itself and may still go by
// itself. A row that waits for the owner (buttons shown, or over 10 minutes old) blocks nothing.
function waitsAhead(router: Router, st: State, row: InboxRow, s: Session, now: number): boolean {
  if (row.state !== 'waiting' || row.reason === null || !ENDS_BY_ITSELF.has(row.reason) || !mayAutoDeliver(row, now)) return false
  return row.reason === 'starting' ? startsAs(st, row, s) : isFor(router, row, s)
}

// Called by send() in mode "keep", before a message that did not come from wake is handed to `s`: true when it must wait,
// so that it does not overtake. That is while a wake run is handing rows to the session, and while an older message for
// the session waits for a reason the system can end.
export function mustWaitInOrder(router: Router, s: Session, m: Inbound): boolean {
  const intake = router.intake
  if (!intake?.keeps) return false
  const st = stateOf(router)
  // A message that cannot be kept (it has no row, or its outcome is not followed) is not made to wait: it would be lost.
  const own = intake.rowOf(m.intakeKeys ?? [])
  if (own === null || flowOf(m) === undefined) return false
  if (st.running.has(s)) return true
  const now = router.clock.now()
  return intake.messages.open().some((r) => r.id < own && waitsAhead(router, st, r, s, now))
}

// A session registered with a start's token, and its queue is flushed in a moment: until then (and until `done` is
// called) the queued messages count as older rows of this session.
export function expectStart(router: Router, s: Session, token: string): () => void {
  const st = stateOf(router)
  st.expecting.set(s, token)
  return () => {
    if (st.expecting.get(s) === token) st.expecting.delete(s)
  }
}

// The oldest row wake may hand to `s` now, or null. A row that is older than 10 minutes and has no "send now" is passed
// over: it waits for the owner.
function nextFor(router: Router, st: State, messages: MessagesStore, s: Session, now: number): InboxRow | null {
  const open = messages.open()
  for (const row of open) {
    if (row.state !== 'waiting' || row.reason === null || !WAKES.has(row.reason) || row.kind === 'press') continue
    if (!isFor(router, row, s) || !mayAutoDeliver(row, now)) continue
    // A message of somebody else is never kept; if one is here, it is not handed over.
    if (!isOwnerUser((row.payload as Inbound).fromId, router.ownerId)) continue
    // An older message is on its way to the session (a start's queue, or a message a restart is handling again): it goes first.
    const ahead = open.some((o) => o.id < row.id && o.kind !== 'press' && (
      waitsAhead(router, st, o, s, now)
      || (o.state !== 'waiting' && (o.target !== null ? isFor(router, o, s) : o.convKey === row.convKey))
    ))
    return ahead ? null : row
  }
  return null
}

// Hands the waiting rows of a session over, oldest first, and looks again after each one until none is left: a message
// that came in meanwhile has waited (mustWaitInOrder) and is found here. One run per session at a time.
async function wakeSession(router: Router, st: State, messages: MessagesStore, s: Session): Promise<void> {
  if (st.running.has(s)) return
  st.running.add(s)
  try {
    for (;;) {
      // A lock is never passed by a kept message: the rows stay as they are.
      if (router.locked || !canReceiveNow(router, s)) return
      const row = nextFor(router, st, messages, s, router.clock.now())
      if (row === null) return
      if ((await handOver(router, row, s)) === 'handed') continue
      // It waits again for the session (the next look takes it), or for the owner (a hold: the rows behind it go on).
      const reason = messages.get(row.id)?.reason
      if (reason !== null && reason !== undefined && WAKES.has(reason)) return
    }
  } finally {
    st.running.delete(s)
  }
}

// Looks for kept messages that can go on now.
//  - With a session: the rows of that session.
//  - With a reason: the rows that wait for it (the lock was opened, the rate limit has room).
//  - With neither (the sweep's look): everything that can go on, which catches what nothing announced.
export async function wake(router: Router, why: { session?: Session; spawnToken?: string; reason?: WaitReason }): Promise<void> {
  const intake = router.intake
  if (!intake?.keeps) return
  const st = stateOf(router)
  const all = why.session === undefined && why.reason === undefined
  // The lock was opened: what came in during it is never sent on by itself. The owner is asked about each one.
  if (all || why.reason === 'locked') await askLocked(router).catch((e: unknown) => router.logger.log(`locked messages not asked about: ${errMsg(e)}`))
  if (all || why.reason === 'rate-limit') wakeRate(router, intake.messages)
  if (all || why.reason === 'quota') await wakeQuota(router, st, intake.messages).catch((e: unknown) => router.logger.log(`quota not asked again: ${errMsg(e)}`))
  if (why.reason !== undefined) return
  const sessions = why.session ? [why.session] : router.registry.list().filter((s) => canReceiveNow(router, s))
  // The sessions do not wait for each other; the rows of one session go one after the other.
  await Promise.all(sessions.map((s) =>
    wakeSession(router, st, intake.messages, s).catch((e: unknown) => router.logger.log(`kept messages of ${s.name} not handed over: ${errMsg(e)}`))))
}

// The messages that were kept because the owner sent too fast go on from the start, oldest first, through the queue of
// their conversation: they are routed as new messages are, and the limiter does not count them again. A lock is never
// passed: while it holds, nothing goes on.
function wakeRate(router: Router, messages: MessagesStore): void {
  if (router.locked) return
  const now = router.clock.now()
  if (!router.limiter.hasRoom(now)) return
  for (const row of messages.open()) {
    if (row.state !== 'waiting' || row.reason !== 'rate-limit' || row.kind === 'press' || !mayAutoDeliver(row, now)) continue
    // Still in its first handling: the next look takes it, and the ones behind it wait with it.
    if (router.intake?.busy(row.id)) return
    try {
      endButtons(router, messages, row.id, now)
      goOnAgain(router, messages.apply(row.id, { event: { t: 'resume' } }, now))
    } catch (e) {
      router.logger.log(`kept message not taken: ${errMsg(e)}`)
    }
  }
}

// At most this many characters of a message are shown in the question about it.
export const LOCKED_SHOWN_MAX = 300

// What kind of message it is, when it is more than text.
function kindLine(m: Inbound): string {
  if (m.album && m.album.length > 0) {
    const names = m.album.map((f) => f.fileName).filter((n): n is string => n !== undefined)
    return ` It is an album of ${m.album.length} files${names.length > 0 ? `: ${names.join(', ')}` : ''}.`
  }
  if (m.kind === 'voice') return ' It is a voice note.'
  if (m.kind === 'photo') return ' It is a photo.'
  if (m.kind === 'text' || m.kind === 'edited') return ''
  return ` It is a file${m.fileName ? `: ${m.fileName}` : ` (${m.kind})`}.`
}

// What a question about a message was built from: its kind, text and files. A tap is taken only while the message still
// has this content (handlers/late.ts).
export function contentHash(row: InboxRow): string {
  const m = row.payload as Inbound
  const files = m.album && m.album.length > 0 ? m.album.map((f) => [f.kind, f.fileRef ?? '', f.fileName ?? '']) : [[m.kind, m.fileRef ?? '', m.fileName ?? '']]
  return createHash('sha256').update(JSON.stringify([row.kind, m.kind, m.text ?? '', files])).digest('hex')
}

// The question about a message that came in while the router was locked. The message above it in the chat may have been
// edited or deleted since, and Send now sends what is stored: so the question shows the stored content itself, as plain
// text, cut to LOCKED_SHOWN_MAX characters with the number of the rest. `edited` says that an edit changed it.
export function lockedPrompt(row: InboxRow, edited: 'no' | 'during' = 'no'): string {
  const m = row.payload as Inbound
  const head = row.kind === 'edit'
    ? 'This edit of an earlier message came in while the bot was locked, so it was not handled.'
    : 'This came in while the bot was locked, so it was not handled.'
  const changed = edited === 'during' ? ' It was edited during the lock; this is its newest text.' : ''
  const chars = Array.from(m.text ?? '')
  const shown = chars.length === 0 ? '(no text)'
    : chars.length > LOCKED_SHOWN_MAX ? `${chars.slice(0, LOCKED_SHOWN_MAX).join('')}… (${chars.length - LOCKED_SHOWN_MAX} more characters)` : chars.join('')
  return `${head}${changed}${kindLine(m)}\n${shown}\nUse a button below to send it now, or drop it.`
}

// /lock means: ignore every message until the router is unlocked at the desk. Whoever wrote during the lock may not be the
// owner, so a message that came in then is never sent on by itself, however young it is. Once the router is unlocked the
// owner is asked about each one, once, oldest first (Send now / Drop). Nothing is shown while the lock holds. Called at
// the unlock and at every sweep, which also covers a start after a restart.
// A message and its edits that all came in during the lock are one question: the newest text is put into the message
// (it is what the question shows and what Send now sends) and the edit rows end. Of several edits of a message that is not
// itself asked about here, only the newest is asked about.
export async function askLocked(router: Router): Promise<void> {
  const intake = router.intake
  if (!intake?.keeps || router.locked) return
  const st = stateOf(router)
  const messages = intake.messages
  const live = messages.liveButtons('late')
  const waits = (r: InboxRow | null): r is InboxRow => r !== null && r.state === 'waiting' && r.reason === 'locked' && r.kind !== 'press'
  const open = messages.open().filter(waits)
  for (const first of open) {
    // One that has a live question is not asked again. One whose question ended without an answer (its content had
    // changed at the tap) is.
    if (st.asking.has(first.id) || live.some((b) => b.inboxId === first.id)) continue
    // Locked again while the earlier ones were asked: the rest waits for the next unlock.
    if (router.locked) return
    let row = messages.get(first.id)
    if (!waits(row)) continue
    // Looked at again right before the question, after every wait of this loop: another run of this function may have
    // asked about the row meanwhile, and one question is enough.
    if (st.asking.has(first.id) || messages.liveButtons('late').some((b) => b.inboxId === first.id)) continue
    const now = router.clock.now()
    // The edits of the same chat message that wait for the lock too, oldest first, as they are now.
    const edits = open
      .filter((e) => e.kind === 'edit' && e.id !== first.id && !live.some((b) => b.inboxId === e.id) && e.chatId === first.chatId && e.messageId === first.messageId)
      .map((e) => messages.get(e.id))
      .filter(waits)
    let edited = false
    if (row.kind === 'edit' && edits.some((e) => e.id > first.id)) {
      messages.apply(row.id, { event: { t: 'drop' }, set: { outcome: 'replaced by a newer edit' } }, now)
      continue
    }
    const newest = edits.at(-1)
    if (row.kind === 'message' && newest && 'text' in row.payload && 'text' in newest.payload) {
      // The text first, then the ends of the edit rows: a stop in between leaves the edits to be put in again.
      const marked = lockMarked([row.payload, ...edits.map((e) => e.payload)]) ? { lockedIn: true as const } : {}
      row = messages.patch(row.id, { payload: { ...row.payload, text: newest.payload.text, ...marked } }, now)
      for (const e of edits) messages.apply(e.id, { event: { t: 'drop' }, set: { outcome: 'put into the message it edits' } }, now)
      edited = true
    }
    st.asking.add(row.id)
    try {
      // The question and the mark of its content come from the same read of the row.
      await askOwner(router, row, inboundOf(row), lockedPrompt(row, edited ? 'during' : 'no'), { content: contentHash(row) })
    } finally {
      st.asking.delete(first.id)
    }
  }
}

// How often the quota is asked again for the messages that wait for it.
export const QUOTA_ASK_EVERY_MS = 5 * 60_000

// The quota was asked just now (a message was not started for it): the next asking is QUOTA_ASK_EVERY_MS later.
export function noteQuotaAsked(router: Router): void {
  stateOf(router).quotaAskedAt = router.clock.now()
}

// The messages that were not started for the quota: when it is back, they are started with the rights of their rows.
async function wakeQuota(router: Router, st: State, messages: MessagesStore): Promise<void> {
  const now = router.clock.now()
  const waiting = messages.open().filter((r) => r.state === 'waiting' && r.reason === 'quota' && mayAutoDeliver(r, now))
  if (waiting.length === 0 || router.locked || now - st.quotaAskedAt < QUOTA_ASK_EVERY_MS) return
  st.quotaAskedAt = now
  const answers = new Map<string, string | null>()
  for (const row of waiting) {
    const profile = row.target?.start?.profile
    if (profile === undefined) continue
    if (!answers.has(profile)) answers.set(profile, await quotaBlock(router, profile))
    if (answers.get(profile) !== null) continue
    const at = router.clock.now()
    const fresh = messages.get(row.id)
    if (!fresh || fresh.state !== 'waiting' || fresh.reason !== 'quota' || !mayAutoDeliver(fresh, at) || router.intake?.busy(row.id)) continue
    try {
      messages.apply(row.id, { event: { t: 'resume' } }, at)
      endButtons(router, messages, row.id, at)
      goOnLate(router, fresh)
    } catch (e) {
      router.logger.log(`kept message not started: ${errMsg(e)}`)
    }
  }
}

// Hands one waiting row to its session. The row is taken out of its wait before anything is awaited, so a second run or a
// tap on its button cannot take it too. 'waiting': it was not handed over and still waits (again for the session, or for
// the owner when a gate held it).
export async function handOver(router: Router, row: InboxRow, s: Session): Promise<'handed' | 'waiting'> {
  const intake = router.intake
  if (!intake?.keeps) return 'waiting'
  const messages = intake.messages
  const now = router.clock.now()
  const fresh = messages.get(row.id)
  if (!fresh || fresh.state !== 'waiting' || fresh.reason === null || !WAKES.has(fresh.reason)) return 'waiting'
  if (fresh.target === null || !mayAutoDeliver(fresh, now)) return 'waiting'
  if (router.locked || !canReceiveNow(router, s) || !rightsFit(s, fresh.target)) return 'waiting'
  // A row that was kept before its body was made (a message sent on late for a session that was away) is prepared here: left
  // as it is, it would never be handed over and would hold back every newer message of the session.
  if (fresh.prepared === null) return prepareKept(router, fresh, s)
  try {
    messages.apply(row.id, { event: { t: 'resume' } }, now)
  } catch (e) {
    router.logger.log(`kept message not taken: ${errMsg(e)}`)
    return 'waiting'
  }
  endButtons(router, messages, row.id, now)
  const m = inboundOf(fresh)
  openInbound(m)
  const flow = flowOf(m)
  // A hand-over that a failure cut off after it had begun may have arrived: the next one says so.
  const repeat = fresh.isRepeat || fresh.step === 'deliver'
  // A message an addon held and that left its hold was released by the owner: the gate is not asked about it again.
  const released = messages.waits(row.id).some((w) => w.reason === 'held')
  const work = () => send(router, s, m, fresh.prepared ?? { body: '', meta: {} }, { woken: true, repeat, bypassGate: released })
  try {
    if (flow) await runTraced(flow.trace, work, flow.messageId)
    else await work()
  } catch (e) {
    router.logger.log(`kept message not handed over: ${errMsg(e)}`)
  }
  const after = messages.get(row.id)
  // send() always notes an outcome. A row it left without one (it threw) waits again, with its step: nothing is lost.
  if (after?.state === 'routed') {
    try {
      messages.wait(row.id, 'not-connected', fresh.target.name || null, router.clock.now())
    } catch (e) {
      router.logger.log(`kept message not put back: ${errMsg(e)}`)
    }
    return 'waiting'
  }
  return after?.state === 'handed' ? 'handed' : 'waiting'
}

// Makes the body of a kept row that has none, then hands it over. A row that cannot be prepared ends its wait for the
// session the way a new message does (its download or transcription failed: it waits for that, with Retry / Drop), so it
// blocks nothing.
async function prepareKept(router: Router, row: InboxRow, s: Session): Promise<'handed' | 'waiting'> {
  const intake = router.intake
  if (!intake) return 'waiting'
  const m = inboundOf(row)
  openInbound(m)
  let p: Prepared | null = null
  let threw = false
  try {
    p = await prepare(router, m, m.text)
  } catch (e) {
    threw = true
    router.logger.log(`kept message not prepared: ${errMsg(e)}`)
  }
  const now = intake.messages.get(row.id)
  if (!now || now.state !== 'waiting' || now.reason !== row.reason) return 'waiting'
  if (!p) {
    // Not prepared and still waiting for the session: there is nothing to hand over, now or later (a voice note with no
    // speech). The row ends here, so it is not tried at every wake and holds nobody back. prepare has said why; an error
    // is said once here.
    try {
      intake.messages.apply(row.id, { event: { t: 'drop' }, set: { outcome: 'not prepared' } }, router.clock.now())
      endButtons(router, intake.messages, row.id, router.clock.now())
    } catch (e) {
      router.logger.log(`kept message without a body not ended: ${errMsg(e)}`)
    }
    if (threw) void sayMustSee(router, 'This message could not be made ready for the session, so it was not sent. Send it again.', m.messageId, inboundTarget(router, m)).catch(() => {})
    return 'waiting'
  }
  intake.messages.patch(row.id, { prepared: p }, router.clock.now())
  return handOver(router, row, s)
}

// The buttons under a row that goes on by itself are over: a tap on them would find nothing to do.
export function endButtons(router: Router, messages: MessagesStore, id: number, now: number): void {
  let live: ButtonRow[]
  try {
    live = messages.liveButtons('late')
  } catch {
    return
  }
  for (const b of live) {
    if (b.inboxId !== id) continue
    messages.voidButton(b.id, now)
    if (b.messageId !== null) void router.chat.editKeyboard?.(b.messageId, [], { dm: b.dm }).catch(() => {})
  }
}

// What the owner is asked about a message that has waited for 10 minutes.
function stillWaits(router: Router, row: InboxRow): string {
  const tail = 'and this is more than 10 minutes old. Use a button below to send it'
  if (row.reason === 'rate-limit') return `This is still kept for the rate limit, ${tail}, or drop it.`
  const who = row.target?.name || 'The session'
  // Its session is there: it waits its turn behind earlier messages, and saying "not connected" would be false.
  const s = row.target ? findSession(router, row.target) : null
  if (s && canReceiveNow(router, s)) return `This still waits behind earlier messages for ${who}, ${tail} now, or drop it.`
  return `${who} is still not connected, ${tail} when ${row.target?.name ? 'it' : 'the session'} is back, or drop it.`
}

// Called at every sweep. A row that has waited for 10 minutes no longer goes by itself: the owner gets Send now / Drop,
// once. (The end after 24 hours is expireLate in handlers/late.ts.) Then the rows that can go on now are looked for.
export async function sweepWaiting(router: Router, now: number): Promise<void> {
  const intake = router.intake
  if (!intake?.keeps) return
  const st = stateOf(router)
  const messages = intake.messages
  let due: InboxRow[] = []
  let live: ButtonRow[] = []
  try {
    due = messages.due(now, AUTO_DELIVER_MS)
    live = messages.liveButtons('late')
  } catch (e) {
    router.logger.log(`waiting messages not read: ${errMsg(e)}`)
  }
  const asked: Array<Promise<void>> = []
  for (const row of due) {
    if (row.reason === null || !SWEEP_ASKS.has(row.reason) || row.kind === 'press') continue
    if (st.asking.has(row.id)) continue
    // Its buttons are there already (a message not started for the quota shows them at once): from now on it waits for
    // the tap, and nothing goes by itself.
    if (live.some((b) => b.inboxId === row.id)) {
      intake.noteAsked(row.id)
      continue
    }
    st.asking.add(row.id)
    asked.push(
      askOwner(router, row, inboundOf(row), stillWaits(router, row))
        .catch((e: unknown) => router.logger.log(`waiting message not asked about: ${errMsg(e)}`))
        .finally(() => { st.asking.delete(row.id) }),
    )
  }
  await Promise.all(asked)
  await wake(router, {})
}
