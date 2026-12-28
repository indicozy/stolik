// The [📊 Status] button under the last answer of a session. It goes on as soon as an answer is sent, also in the middle of
// a turn, and a newer answer moves it. A new message of the owner does not take it off: it stays while the session works.
// It goes with the close of the session and with the sweep that finds the session gone. A tap on a message whose key is a
// live session works, so the button still works after a router restart (the key is a process id and a start time). A tap
// only reads the session: its status goes out as a silent reply, and nothing about the session changes.
import type { ButtonPress, MessageId } from '../../brain/chat-types.ts'
import type { SessionKey } from '../../brain/sessions.ts'
import type { Router } from '../core.ts'
import { errMsg } from '../log.ts'
import { logOutgoing, recordMsg } from '../send.ts'
import type { Session } from '../state.ts'
import { inTopic, sendTarget } from '../topics.ts'
import { buildStatusText } from '../status-text.ts'

const PREFIX = 'st:'
const LABEL = '📊 Status'
// Telegram's limit for callback data. A longer key gets no button.
const MAX_BYTES = 64
// The retired [Done, close] button used this prefix. Its taps close nothing.
const RETIRED_PREFIX = 'cd:'

export function parseStatusButton(data: string): string | null {
  return data.startsWith(PREFIX) && data.length > PREFIX.length ? data.slice(PREFIX.length) : null
}

// An answer of the session went out: the button moves to its last message. The older message loses its button even when
// the new one cannot carry one (its key is too long, or the config turns the button off).
export function noteAnswer(router: Router, s: Session, ids: readonly MessageId[]): void {
  const last = ids.at(-1)
  if (last === undefined) return
  const older = router.statusButtons.get(s.key)
  if (older !== undefined && older !== last) void clearStatusButton(router, s.key)
  if (!router.statusButton || router.closing.has(s.key) || !router.chat.editKeyboard) return
  const data = `${PREFIX}${s.key}`
  if (Buffer.byteLength(data) > MAX_BYTES) return
  // Set before the edit, so an answer that arrives while the edit waits moves the button again.
  router.statusButtons.set(s.key, last)
  router.chat.editKeyboard(last, [[{ text: LABEL, data }]]).catch((e: unknown) => {
    if (router.statusButtons.get(s.key) === last) router.statusButtons.delete(s.key)
    router.logger.log(`status button failed for ${s.name}: ${errMsg(e)}`)
  })
}

// Takes the button off the message that carries it, if any.
export async function clearStatusButton(router: Router, key: SessionKey): Promise<void> {
  const messageId = router.statusButtons.get(key)
  if (messageId === undefined) return
  router.statusButtons.delete(key)
  await router.chat.editKeyboard?.(messageId, []).catch((e: unknown) => router.logger.log(`status button not removed: ${errMsg(e)}`))
}

// From the periodic sweep: the buttons of sessions that ended by themselves.
export function dropOldStatusButtons(router: Router): void {
  const live = new Set(router.registry.list().map((s) => s.key))
  for (const key of router.statusButtons.keys()) if (!live.has(key)) void clearStatusButton(router, key)
}

export async function onStatusButton(router: Router, cb: ButtonPress, key: string): Promise<void> {
  const ack = (text?: string) => router.chat.ackButton(cb.pressId, text).catch(() => {})
  const s = router.registry.list().find((x) => String(x.key) === key)
  if (!s) {
    await ack('This session has ended.')
    if (cb.message !== null) await router.chat.editKeyboard?.(cb.message, [], { dm: cb.chat.kind === 'dm' }).catch(() => {})
    return
  }
  await ack()
  const text = buildStatusText(router, s, router.clock.now())
  const replyTo = cb.message
  // The notice goes the way close.ts sends its notices, in the session's topic. Not sendForSession: no history, no ledger,
  // no button, and no markSent.
  await inTopic(router, s, sendTarget(router, 'answer', s), (t) =>
    router.chat.sendText(text, { ...t, ...(replyTo !== null ? { replyTo } : {}), level: 'silent' }),
  )
    .then(({ value, to }) => {
      recordMsg(router, s, value, to.thread ?? null)
      logOutgoing(router, { kind: 'notice', text, tg_message_id: value })
    })
    .catch((e: unknown) => router.logger.log(`status failed for ${s.name}: ${errMsg(e)}`))
}

// The retired [Done, close] button: it closes nothing. The owner is told to send /close, and the button comes off.
export function parseRetiredCd(data: string): boolean {
  return data.startsWith(RETIRED_PREFIX)
}

export async function onRetiredCd(router: Router, cb: ButtonPress): Promise<void> {
  await router.chat.ackButton(cb.pressId, 'This button is gone. Send /close to close a session.').catch(() => {})
  if (cb.message !== null) await router.chat.editKeyboard?.(cb.message, [], { dm: cb.chat.kind === 'dm' }).catch(() => {})
}
