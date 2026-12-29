// The buttons under a message that a restart left to the owner (replay.ts): Send now, Run again or Retry, and Drop. A tap
// is taken once: the claim and the change of the message are one write, so a restart cannot take the tap twice.
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { ButtonPress, Inbound, MessageId } from '../../brain/chat-types.ts'
import { ASK_EXPIRE_MS } from '../../brain/inbox.ts'
import type { ButtonRow, InboxRow } from '../../brain/messages-types.ts'
import type { Router } from '../core.ts'
import { errMsg } from '../log.ts'
import { goOnLate, inboundOf } from '../replay.ts'
import { logOutgoing, say } from '../send.ts'
import type { Rows } from '../state.ts'
import type { Prepared } from '../shared.ts'
import { deliverable } from '../deliver.ts'
import { askWhichWith } from './route.ts'
import { inboundTarget } from '../topics.ts'

// Callback data: lt:<12 hex digits of the button's ref>:<s or d>. Telegram allows 64 bytes; this is 18.
export type LateTap = { ref: string; action: 'send' | 'drop' }

export function parseLateCallback(data: string): LateTap | null {
  const m = /^lt:([0-9a-f]{12}):([sd])$/.exec(data)
  if (!m) return null
  return { ref: m[1] ?? '', action: m[2] === 'd' ? 'drop' : 'send' }
}

// The label of the go-on button, by why the message waits for the owner.
export function goLabel(row: InboxRow): string {
  if (row.reason === 'interrupted') return 'Run again'
  if (row.reason === 'start-failed' || row.reason === 'transcription-failed' || row.reason === 'download-failed') return 'Retry'
  if (row.reason === 'quota') return 'Start anyway'
  return 'Send now'
}

// A step that means something at start is kept: a command or an addon runs again from where it was, the rest starts over.
const KEEP_STEP = /^(command:|prefix:|addon:)/

// A step of a command that answers a question or a permission: a restart cut it off, and whether the answer arrived is not known.
const ANSWER_STEPS = new Set(['command:answer', 'command:/allow', 'command:/deny'])
const CUT_OFF_TEXT = 'A restart cut off your answer to a question. It may or may not have arrived. Look at the session.'

// Tells the owner about a message that does not go on by itself, with its buttons. The button is recorded only after the
// notice went out: a notice that failed is asked again at the next start.
// A cut-off answer is not offered again: the owner is told, with no buttons, and the row ends as dropped.
export async function askOwner(router: Router, row: InboxRow, m: Inbound, text: string, opts: { dropOnly?: boolean; label?: string; early?: boolean } = {}): Promise<void> {
  const messages = router.intake?.messages
  if (!messages) return
  const cut = row.step !== null && ANSWER_STEPS.has(row.step)
  const ref = randomBytes(6).toString('hex')
  const label = opts.label ?? goLabel(messages.get(row.id) ?? row)
  const to = inboundTarget(router, m)
  // `dropOnly`: the message goes on by itself, so there is nothing to send now.
  const rows: Rows = [[...(opts.dropOnly ? [] : [{ text: label, data: `lt:${ref}:s` }]), { text: 'Drop', data: `lt:${ref}:d` }]]
  const shown = cut ? CUT_OFF_TEXT : text
  let messageId: MessageId
  try {
    messageId = await router.chat.sendText(shown, { replyTo: m.messageId, ...to, ...(cut ? {} : { rows }) })
  } catch (e) {
    router.logger.log(`send failed: ${errMsg(e)}`)
    return
  }
  logOutgoing(router, { kind: 'notice', text: shown, tg_message_id: messageId })
  if (cut) {
    messages.apply(row.id, { event: { t: 'drop' }, set: { outcome: 'cut off by a restart' } }, router.clock.now())
    return
  }
  const now = router.clock.now()
  messages.button({
    kind: 'late',
    ref,
    messageId,
    dm: to.dm === true,
    inboxId: row.id,
    outboxId: null,
    payload: { rowId: row.id, text },
    expiresAt: now + ASK_EXPIRE_MS,
  }, now)
  // `early`: the buttons are shown while the message may still go on by itself (the quota may come back). The 10 minutes
  // of the owner's question start when the sweep finds it still waiting.
  if (!opts.early) router.intake?.noteAsked(row.id)
}

// Changes the text of the question that is shown for a row, with its buttons as they are. True when the chat took the
// change: only then may what the buttons send be changed too. False without a live question, or when the edit failed.
export async function refreshAsk(router: Router, rowId: number, text: string): Promise<boolean> {
  const messages = router.intake?.messages
  const b = messages?.liveButtons('late').find((x) => x.inboxId === rowId && x.messageId !== null)
  if (!messages || !b || b.messageId === null) return false
  const row = messages.get(rowId)
  if (!row) return false
  const rows: Rows = [[{ text: goLabel(row), data: `lt:${b.ref}:s` }, { text: 'Drop', data: `lt:${b.ref}:d` }]]
  try {
    await router.chat.editRows(b.messageId, text, rows)
  } catch (e) {
    router.logger.log(`question not changed: ${errMsg(e)}`)
    return false
  }
  messages.updateButton(b.id, { ...(b.payload as object), text }, router.clock.now())
  return true
}

// A tap on one of the buttons. A tap that is not live (taken, dropped, or ended) changes nothing.
export async function onLateCallback(router: Router, cb: ButtonPress, tap: LateTap): Promise<void> {
  const answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  const messages = router.intake?.messages
  const b = messages?.buttonBy('late', tap.ref) ?? null
  if (!messages || !b) return answer('Expired or already answered.')
  if (b.state !== 'live' || b.inboxId === null) return answer('Already handled.')
  const id = b.inboxId
  const row = messages.get(id)
  if (!row) return answer('Already handled.')
  const payload = b.payload as { rowId: number; text: string; routeId?: string }
  const now = router.clock.now()
  let taken = false
  try {
    taken = messages.claim(b.id, tap.action, cb.pressId, now, (tx) => {
      if (tap.action === 'drop') {
        tx.apply(id, { event: { t: 'drop' } }, now)
        return
      }
      const cur = tx.get(id)
      tx.apply(id, { event: { t: 'send-now' }, set: { askedAt: null } }, now)
      if (cur?.step && !KEEP_STEP.test(cur.step)) tx.setStep(id, null, now)
    })
  } catch (e) {
    router.logger.log(`late button not taken: ${errMsg(e)}`)
    taken = false
  }
  if (!taken) {
    if (b.messageId !== null) void router.chat.editKeyboard?.(b.messageId, [], { dm: b.dm }).catch(() => {})
    return answer('Already handled.')
  }
  const mark = tap.action === 'drop' ? '→ Dropped' : row.reason === 'interrupted' ? '→ Run again' : '→ Sent on'
  messages.finishButton(b.id, tap.action === 'drop' ? 'dropped' : 'sent', now)
  answer(tap.action === 'drop' ? 'Dropped' : undefined)
  if (b.messageId !== null) await router.chat.editRows(b.messageId, `${payload.text}\n\n${mark}`, []).catch(() => {})
  if (tap.action === 'drop') {
    // The audio that was kept for a Retry goes with the message, and so do the route buttons shown for it.
    dropFiles(row)
    if (payload.routeId !== undefined) router.routePending.delete(payload.routeId)
  }
  if (tap.action === 'send') goOnLate(router, row)
}

// The kept audio of a message that ended without a transcript.
function dropFiles(row: InboxRow): void {
  for (const f of row.files) if (f.kind === 'voice') rmSync(f.path, { force: true })
}

// The route buttons for a message the owner sent on and that has no session it may go to by itself (replay.ts), with a
// Drop button in the same keyboard. The owner's pick names the session: the router guesses nothing.
export async function offerRoute(router: Router, row: InboxRow, m: Inbound, prepared: Prepared): Promise<void> {
  const messages = router.intake?.messages
  if (!messages) return
  const ref = randomBytes(6).toString('hex')
  const asked = await askWhichWith(router, deliverable(router), m, prepared, [[{ text: 'Drop', data: `lt:${ref}:d` }]])
  if (!asked) return
  const now = router.clock.now()
  messages.button({
    kind: 'late', ref, messageId: asked.messageId, dm: inboundTarget(router, m).dm === true, inboxId: row.id, outboxId: null,
    payload: { rowId: row.id, text: asked.text, routeId: asked.id }, expiresAt: now + ASK_EXPIRE_MS,
  }, now)
  router.intake?.noteAsked(row.id)
}

const EXPIRED_TEXT = 'Not sent: nobody chose within 24 hours.'

// A waiting message that nobody chose on within 24 hours is ended: its button and keyboard go, and the owner is told once
// under the message. Nothing is sent. A failure on one row is logged and the other rows go on.
export function expireLate(router: Router, now: number): void {
  const intake = router.intake
  if (!intake?.replays) return
  const messages = intake.messages
  let live: ButtonRow[]
  try {
    live = messages.liveButtons('late')
  } catch (e) {
    router.logger.log(`late buttons not read for expiry: ${errMsg(e)}`)
    return
  }
  for (const row of messages.open()) {
    if (row.state !== 'waiting' || row.askedAt === null || now - row.askedAt < ASK_EXPIRE_MS) continue
    try {
      messages.apply(row.id, { event: { t: 'expire' } }, now)
      dropFiles(row)
      const b = live.find((x) => x.inboxId === row.id)
      if (b) messages.voidButton(b.id, now)
      if (b && b.messageId !== null) void router.chat.editKeyboard?.(b.messageId, [], { dm: b.dm }).catch(() => {})
      const m = inboundOf(row)
      void say(router, EXPIRED_TEXT, m.messageId, inboundTarget(router, m))
    } catch (e) {
      router.logger.log(`late message not expired: ${errMsg(e)}`)
    }
  }
}
