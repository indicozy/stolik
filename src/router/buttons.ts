// Config `buttons: "durable"`: the seam between the handlers of multi-tap buttons and the rows of the message store
// (pending-store.ts). With `buttons` in memory every function here does nothing and says so, and the handlers work on their
// maps as before. With "durable":
//  - what a keyboard showed (its labels and callback data) and what stands behind it are one row, written when it is shown;
//  - a tap reads that row once and acts on what it read, never on a newer listing;
//  - a final tap claims the row: one tap wins, a second one is "Already handled";
//  - a claim that was never finished (the router was killed) is told at the next start, with Do it again.
import type { ButtonPress, MessageId, SendTarget } from '../brain/chat-types.ts'
import type { ButtonKind, ButtonRow, MessagesStore } from '../brain/messages-types.ts'
import type { Router } from './core.ts'
import { durablePending, type PendingStore } from './pending-store.ts'
import { errMsg } from './log.ts'

export const HANDLED_TEXT = 'Already handled.'

// One button as it was shown.
export type ShownButton = { label: string; data: string }
// What is kept for one keyboard: the entry of its handler (plain data), the buttons as shown, and where its answers go.
export type Kept<T> = { v: T; shown: ShownButton[]; to?: SendTarget }

function isKept(raw: unknown): Kept<unknown> | null {
  if (typeof raw !== 'object' || raw === null) return null
  const k = raw as { v?: unknown; shown?: unknown }
  if (k.v === undefined || k.v === null || !Array.isArray(k.shown)) return null
  if (!k.shown.every((b) => typeof b === 'object' && b !== null && typeof (b as ShownButton).label === 'string' && typeof (b as ShownButton).data === 'string')) return null
  return raw as Kept<unknown>
}

const stores = new WeakMap<Router, Map<ButtonKind, PendingStore<Kept<unknown>>>>()

// The rows of one kind, or null when the buttons are kept in memory.
export function rowsOf(router: Router, kind: ButtonKind, cap = Infinity): PendingStore<Kept<unknown>> | null {
  const messages = router.buttonRows
  if (!messages) return null
  let byKind = stores.get(router)
  if (!byKind) stores.set(router, (byKind = new Map()))
  let st = byKind.get(kind)
  if (!st) byKind.set(kind, (st = durablePending<Kept<unknown>>(messages, kind, router.clock, isKept, cap, (l) => router.logger.log(l))))
  return st
}

// Keeps what a keyboard shows. `place`: the message that carries it, when it is known already.
export function keepShown<T>(router: Router, kind: ButtonKind, id: string, v: T, shown: ShownButton[], ttlMs: number, cap: number, opts: { to?: SendTarget; messageId?: MessageId | null; dm?: boolean; inboxId?: number | null } = {}): void {
  rowsOf(router, kind, cap)?.put(id, { v, shown, ...(opts.to ? { to: opts.to } : {}) }, ttlMs, { messageId: opts.messageId ?? null, dm: opts.dm === true, inboxId: opts.inboxId ?? null })
}

export function placeShown(router: Router, kind: ButtonKind, id: string, messageId: MessageId, dm: boolean): void {
  rowsOf(router, kind)?.place(id, { messageId, dm })
}

// What the row of a keyboard says at a tap, read once:
//  'memory': the buttons are kept in memory, the handler's own map decides, as before.
//  'live':   the entry as it was kept. The handler acts on this, not on what it has in memory.
//  'used':   a tap took it already.
//  'gone':   unknown, expired, ended, or not readable.
export type AtTap<T> = { state: 'memory' } | { state: 'live'; v: T; shown: ShownButton[] } | { state: 'used' } | { state: 'gone' }

export function atTap<T>(router: Router, kind: ButtonKind, id: string): AtTap<T> {
  const rows = rowsOf(router, kind)
  if (!rows) return { state: 'memory' }
  const k = rows.get(id)
  if (k) return { state: 'live', v: k.v as T, shown: k.shown }
  return { state: rows.state(id) === 'used' ? 'used' : 'gone' }
}

// The claim of a final tap. True in memory (nothing to claim) and for the one tap that wins. `effect` runs in the write of
// the claim.
export function takeTap(router: Router, kind: ButtonKind, id: string, cb: ButtonPress, effect?: (tx: MessagesStore) => void): boolean {
  const rows = rowsOf(router, kind)
  return rows ? rows.claim(id, cb.data, cb.pressId, effect) : true
}

// The end of a claimed tap: done with `result`, or live again with `next` (the entry goes on to a next tap).
export function endTap<T>(router: Router, kind: ButtonKind, id: string, result: string, next?: { v: T; shown: ShownButton[]; to?: SendTarget }): void {
  const rows = rowsOf(router, kind)
  if (!rows) return
  if (next) rows.revive(id, next)
  else rows.finish(id, result)
}

// A change of an entry that is not a final tap (a page, another view).
export function updateShown<T>(router: Router, kind: ButtonKind, id: string, v: T, shown: ShownButton[], to?: SendTarget): void {
  rowsOf(router, kind)?.update(id, { v, shown, ...(to ? { to } : {}) })
}

export function dropShown(router: Router, kind: ButtonKind, id: string): void {
  rowsOf(router, kind)?.drop(id)
}

// The kinds whose final tap is a claim here.
const CLAIMED_KINDS: ReadonlySet<ButtonKind> = new Set<ButtonKind>(['route', 'resume', 'oc'])

// At start: a tap that was taken and never finished (the router was killed between the claim and the end of what the tap
// does). Nothing runs again by itself. The entry is live again as it was shown, and the owner gets one line with the button
// that was tapped, as Do it again: its callback data is the same, so the same handler takes it.
const cutPresses = new WeakMap<Router, Set<string>>()

// Read at start, before anything else looks at the taps of the last run: the claimed buttons of these kinds, and the press
// each was claimed by. The replay says nothing about such a press (wasCutOffTap): it gets the one line below.
export function cutOffTaps(router: Router): ButtonRow[] {
  const messages = router.buttonRows
  if (!messages) return []
  try {
    const cut = messages.claimedButtons().filter((b) => CLAIMED_KINDS.has(b.kind))
    // A cut-off verdict of a permission prompt is not offered again: it is repeated when its session is back (perm-rows.ts).
    const quiet = [...cut, ...messages.claimedButtons().filter((b) => b.kind === 'perm')]
    cutPresses.set(router, new Set(quiet.flatMap((b) => (b.pressKey === null ? [] : [b.pressKey]))))
    return cut
  } catch (e) {
    router.logger.log(`interrupted taps not read: ${errMsg(e)}`)
    return []
  }
}

export function wasCutOffTap(router: Router, pressId: string): boolean {
  return cutPresses.get(router)?.has(pressId) === true
}

// Whether a message that waited for the choice of a session no longer does: the choice was made.
export function choiceMade(messages: MessagesStore, inboxId: number): boolean {
  const row = messages.get(inboxId)
  if (!row || (row.state === 'waiting' && row.reason === 'needs-choice')) return false
  return messages.waits(inboxId).some((w) => w.reason === 'needs-choice')
}

export async function tellInterruptedTaps(router: Router, cut: ButtonRow[]): Promise<void> {
  const messages = router.buttonRows
  if (!messages) return
  for (const b of cut) {
    const now = router.clock.now()
    const k = isKept(b.payload)
    const data = b.claimedBy
    try {
      if (!k || data === null || b.expiresAt <= now) {
        messages.finishButton(b.id, 'interrupted', now)
        continue
      }
      // The pick of a session for a message of an earlier run moves the message's row on in the write of its claim (it
      // then has its target): the start hands the message over by itself, and there is nothing to do again.
      if (b.kind === 'route' && /^rt:s:/.test(data) && b.inboxId !== null && choiceMade(messages, b.inboxId) && messages.get(b.inboxId)?.target != null) {
        messages.finishButton(b.id, 'sent', now)
        continue
      }
      if (!messages.reviveButton(b.id, k, now)) continue
      const label = k.shown.find((s) => s.data === data)?.label ?? 'a button'
      const to: SendTarget = k.to ?? (b.dm ? { dm: true } : {})
      await router.chat.sendText(`Your tap on ${label} was interrupted.`, { ...to, ...(b.messageId !== null ? { replyTo: b.messageId } : {}), rows: [[{ text: 'Do it again', data }]] })
    } catch (e) {
      router.logger.log(`interrupted tap not told: ${errMsg(e)}`)
    }
  }
}

// The messages whose keyboards still work after a restart: those of the live rows, of every kind.
export function liveKeyboardIds(router: Router): Set<string> {
  const messages = router.buttonRows
  const out = new Set<string>()
  if (!messages) return out
  for (const kind of ['route', 'resume', 'oc', 'addon', 'perm', 'echo'] as const) {
    try {
      const now = router.clock.now()
      for (const b of messages.liveButtons(kind)) if (b.messageId !== null && b.expiresAt > now) out.add(String(b.messageId))
    } catch (e) {
      router.logger.log(`live ${kind} buttons not read: ${errMsg(e)}`)
    }
  }
  return out
}
