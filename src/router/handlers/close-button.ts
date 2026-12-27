// The [Done, close] button under the last answer of a session the router started. It is put on when the turn ends, by an
// edit of the keyboard only. A session has one at most: it goes with the next message, the next answer, the close and the
// stop of the router. A tap counts only on the message that carries the button now, because a session key can be a
// process id, and the system uses those again.
import type { ButtonPress, MessageId } from '../../brain/chat-types.ts'
import type { SessionKey } from '../../brain/sessions.ts'
import { closeSession } from '../close.ts'
import type { Router } from '../core.ts'
import { errMsg } from '../log.ts'
import { say } from '../send.ts'
import { turnBusy, type Session } from '../state.ts'
import { sendTarget } from '../topics.ts'

const PREFIX = 'cd:'
// Telegram's limit for callback data. A longer key gets no button.
const MAX_BYTES = 64

export function parseCloseButton(data: string): string | null {
  return data.startsWith(PREFIX) && data.length > PREFIX.length ? data.slice(PREFIX.length) : null
}

// An answer of the running turn went out: its last message is the one that may get the button.
export function noteAnswer(router: Router, s: Session, ids: readonly MessageId[]): void {
  const last = ids.at(-1)
  if (last !== undefined) router.turnAnswers.set(s.key, last)
}

// The turn ended. `more`: a message of the owner still waits for its own turn.
export function offerCloseButton(router: Router, s: Session, more: boolean): void {
  const messageId = router.turnAnswers.get(s.key)
  router.turnAnswers.delete(s.key)
  if (messageId === undefined || more || !router.closeButton || !s.spawned || router.closing.has(s.key)) return
  const asks = [...router.pending.values(), ...router.asks.values()].some((x) => x.session.key === s.key)
  const data = `${PREFIX}${s.key}`
  if (asks || Buffer.byteLength(data) > MAX_BYTES || !router.chat.editKeyboard) return
  void clearCloseButton(router, s.key)
  // Set before the edit, so a message that arrives while the edit waits takes the button off again.
  router.closeButtons.set(s.key, messageId)
  router.chat.editKeyboard(messageId, [[{ text: '✅ Done, close', data }]]).catch((e: unknown) => {
    if (router.closeButtons.get(s.key) === messageId) router.closeButtons.delete(s.key)
    router.logger.log(`close button failed for ${s.name}: ${errMsg(e)}`)
  })
}

export async function clearCloseButton(router: Router, key: SessionKey): Promise<void> {
  const messageId = router.closeButtons.get(key)
  if (messageId === undefined) return
  router.closeButtons.delete(key)
  await router.chat.editKeyboard?.(messageId, []).catch((e: unknown) => router.logger.log(`close button not removed: ${errMsg(e)}`))
}

export async function clearAllCloseButtons(router: Router): Promise<void> {
  await Promise.all([...router.closeButtons.keys()].map((key) => clearCloseButton(router, key)))
}

// From the periodic sweep: the buttons and notes of sessions that ended by themselves.
export function dropOldCloseButtons(router: Router): void {
  const live = new Set(router.registry.list().map((s) => s.key))
  for (const key of router.closeButtons.keys()) if (!live.has(key)) void clearCloseButton(router, key)
  for (const key of router.turnAnswers.keys()) if (!live.has(key)) router.turnAnswers.delete(key)
}

export async function onCloseButton(router: Router, cb: ButtonPress, key: string): Promise<void> {
  const ack = (text?: string) => router.chat.ackButton(cb.pressId, text).catch(() => {})
  const s = router.registry.list().find((x) => String(x.key) === key)
  if (s && router.closing.has(s.key)) return ack('Already closing.')
  if (!s || cb.message === null || router.closeButtons.get(s.key) !== cb.message) {
    await ack(s ? 'This button is out of date. Send /close to close a session.' : 'Already closed.')
    if (cb.message !== null) await router.chat.editKeyboard?.(cb.message, [], { dm: cb.chat.kind === 'dm' }).catch(() => {})
    return
  }
  if (turnBusy(s, router.clock.now())) return ack('Still working. Send /close to close it anyway.')
  void ack('Closing')
  router.audit.event({ event: 'close_command', session: s.name, by: 'button' })
  if (await closeSession(router, s, 'request')) return
  await say(router, `Couldn't close ${s.name}: the router doesn't know its process.`, cb.message, sendTarget(router, 'idle-close', s))
}
