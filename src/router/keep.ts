// Mode "keep": a message that failed on the way (its start, its transcription, its download) is not ended. Its row waits
// with the failure as its reason, and the owner gets Retry / Drop under it (handlers/late.ts).
import type { Inbound } from '../brain/chat-types.ts'
import type { InboxRow } from '../brain/messages-types.ts'
import type { Router } from './core.ts'
import { askOwner } from './handlers/late.ts'
import { lockMarked, WAIT_LOCKED, waitOf } from './intake.ts'
import { closeKept, flowOf, settle, type OutcomeFields } from './outcome.ts'

// Makes the row of `m` wait for `reason` (one of the WAIT_ names of intake.ts). Null when the message is not kept: the
// mode is another one, the message has no row, or the store refused the wait. The caller then ends it as it did before.
export function keepRow(router: Router, m: Inbound, reason: string, fields: OutcomeFields = {}): InboxRow | null {
  const intake = router.intake
  if (!intake?.keeps || flowOf(m) === undefined) return null
  const id = intake.rowOf(m.intakeKeys ?? [])
  if (id === null) return null
  // A message the lock caught is marked before it is kept, in its row, so the mark holds over a restart: it never acts as
  // a permission verdict (handlers/inbound.ts). This is the one place a row comes to wait for the lock.
  if (reason === WAIT_LOCKED) {
    const cur = intake.messages.get(id)
    if (!cur) return null
    m.lockedIn = true
    if (!lockMarked([cur.payload])) intake.messages.patch(id, { payload: { ...cur.payload, lockedIn: true } }, router.clock.now())
  }
  settle(router, m, 'queued', { ...fields, reason })
  const row = intake.messages.get(id)
  if (!row || row.state !== 'waiting' || row.reason !== waitOf(reason)) return null
  closeKept(m)
  return row
}

// The same, and the owner is asked under the message with `text`. True when the message is kept.
export async function keepFailed(router: Router, m: Inbound, reason: string, text: string, fields: OutcomeFields = {}): Promise<boolean> {
  // The text is kept with the wait: when the question cannot be sent now, the sweep asks it again with the same words
  // (askAgain in replay.ts).
  const row = keepRow(router, m, reason, { ...fields, detail: fields.detail ?? text })
  if (!row) return false
  await askOwner(router, row, m, text)
  return true
}
