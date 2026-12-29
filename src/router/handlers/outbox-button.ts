// The buttons under the notice of an answer that did not go out (outbox.ts): Try again or Send, and Drop. A tap is taken
// once: the claim of the button and the change in the store are one write, so a restart cannot take the tap twice.
import type { ButtonPress } from '../../brain/chat-types.ts'
import type { Router } from '../core.ts'
import { errMsg } from '../log.ts'
import { afterOutboxTap } from '../outbox.ts'

// Callback data: ob:<12 hex digits of the button's ref>:<t or d>. Telegram allows 64 bytes; this is 18.
export type OutboxTap = { ref: string; action: 'try' | 'drop' }

export function parseOutboxCallback(data: string): OutboxTap | null {
  const m = /^ob:([0-9a-f]{12}):([td])$/.exec(data)
  return m ? { ref: m[1] ?? '', action: m[2] === 'd' ? 'drop' : 'try' } : null
}

// The caller (callbacks.ts) has checked the lock and the owner. A tap that is not live changes nothing.
// Drop ends a row that is still open. Try again and Send write a new row that takes over what the old one had sent (an
// old row that is still open is ended first). The new row is of now: it is tried for 30 minutes like any other, and a
// router that dies after the tap finds it at its next start.
export async function onOutboxCallback(router: Router, cb: ButtonPress, tap: OutboxTap): Promise<void> {
  const answer = (t?: string): Promise<void> => router.chat.ackButton(cb.pressId, t).catch(() => {})
  const store = router.intake?.messages
  const b = store?.buttonBy('outbox', tap.ref) ?? null
  const strip = (): void => {
    if (b && b.messageId !== null) void router.chat.editKeyboard?.(b.messageId, [], { dm: b.dm }).catch(() => {})
  }
  // With the outbox off nothing would send the row: the tap must not say it does.
  if (router.outbox !== 'durable') {
    strip()
    return answer('Not available: the outbox is switched off.')
  }
  if (!store || !b || b.outboxId === null) return answer('Expired or already answered.')
  const row = store.outboxGet(b.outboxId)
  if (b.state !== 'live' || !row) return answer('Already handled.')
  const now = router.clock.now()
  const open = row.settledAt === null
  // The same answer was written again after this row (another button of it, or the session sent it again) and is open
  // or sent: this tap would send it a second time.
  if (tap.action === 'try' && row.session?.key != null && row.turn !== null) {
    const again = store.outboxOfTurn(row.session.key, row.turn).some((r) => r.id > row.id && r.idemKey === row.idemKey && (r.settledAt === null || r.state === 'sent'))
    if (again) {
      store.voidButton(b.id, now)
      strip()
      return answer('Already sent again.')
    }
  }
  let taken = false
  try {
    taken = store.claim(b.id, tap.action, cb.pressId, now, (tx) => {
      if (tap.action === 'drop') {
        if (open) tx.outboxSettle(row.id, 'dropped', now)
        return
      }
      if (open) tx.outboxSettle(row.id, 'failed', now)
      tx.enqueue(
        {
          idemKey: row.idemKey, bodyKey: row.bodyKey, source: row.source, klass: row.klass, session: row.session, turn: row.turn, inboxId: row.inboxId,
          target: row.target, replyTo: row.replyTo, format: row.format, level: row.level, writer: 'durable', kind: row.kind,
          parts: row.parts.map((p) => ({ kind: p.kind, ...(p.body !== null ? { body: p.body } : {}), ...(p.path !== null ? { path: p.path } : {}), optional: p.optional })),
        },
        now,
        { carryFrom: row.id },
      )
    })
  } catch (e) {
    router.logger.log(`outbox button not taken: ${errMsg(e)}`)
  }
  if (!taken) {
    strip()
    return answer('Already handled.')
  }
  // Any other question about the same row is over with this answer.
  for (const other of store.liveButtons('outbox')) {
    if (other.outboxId !== row.id || other.id === b.id) continue
    store.voidButton(other.id, now)
    if (other.messageId !== null) void router.chat.editKeyboard?.(other.messageId, [], { dm: other.dm }).catch(() => {})
  }
  store.finishButton(b.id, tap.action === 'drop' ? 'dropped' : 'sent', now)
  void answer(tap.action === 'drop' ? 'Dropped' : undefined)
  const text = (b.payload as { text?: string } | null)?.text ?? ''
  if (b.messageId !== null) await router.chat.editRows(b.messageId, `${text}\n\n${tap.action === 'drop' ? '→ Dropped' : '→ Sending'}`, []).catch(() => {})
  afterOutboxTap(router, row.id, tap.action)
}
