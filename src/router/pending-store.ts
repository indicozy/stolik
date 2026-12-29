// The entries behind buttons that are more than one tap wide: a list to pick from, a choice of sessions, an addon's button
// data (config `buttons`). `memoryPending` keeps them in the process, as before; `durablePending` keeps each as a row of the
// buttons table of the message store, so a new router on the same file still knows what a keyboard showed.
//  - What a tap does is read from the entry, never from a fresh listing: a tap never does something other than what the
//    keyboard showed.
//  - A final tap is a `claim`: one tap wins, and what stands behind it runs once. A claim that was never finished (the
//    router was killed) is told to the owner at the next start (interruptedTaps).
//  - Strings are written redacted by the store. A payload that cannot be read counts as expired.
import type { MessageId } from '../brain/chat-types.ts'
import type { ButtonKind, ButtonRow, MessagesStore } from '../brain/messages-types.ts'
import type { Clock } from '../ports.ts'
import { crashPoint } from './crashpoint.ts'

// Where the keyboard of an entry is, and the message row it is about. All optional: an entry can be put before its
// message is sent (`place` adds it).
export type PendingPlace = { messageId?: MessageId | null; dm?: boolean; inboxId?: number | null }

export interface PendingStore<T> {
  put(id: string, v: T, ttlMs: number, place?: PendingPlace): void
  // The entry while it is live and not expired.
  get(id: string): T | null
  update(id: string, v: T): void
  // The message that carries the keyboard, once it is known.
  place(id: string, place: PendingPlace): void
  // True for the one tap that wins. `effect` runs in the same write (a throw undoes the claim). `action` is the callback
  // data of the tap: it is what a cut-off tap is offered again with.
  claim(id: string, action: string, pressKey: string, effect?: (tx: MessagesStore) => void): boolean
  // A claimed entry is live again with this value: it goes on to a next tap.
  revive(id: string, v: T): void
  // 'live': it can be tapped. 'used': a tap took it (claimed or done). 'gone': unknown, expired or ended.
  state(id: string): 'live' | 'used' | 'gone'
  // Ends a claimed entry with its result.
  finish(id: string, result: string): void
  // Ends an entry nobody tapped.
  drop(id: string): void
  // The ids of the live entries, oldest first.
  live(): string[]
}

type Mem<T> = { v: T; expiresAt: number; state: 'live' | 'claimed' | 'done' }

export function memoryPending<T>(clock: Clock, cap = Infinity): PendingStore<T> {
  const items = new Map<string, Mem<T>>()
  const liveOne = (id: string): Mem<T> | null => {
    const e = items.get(id)
    return e && e.state === 'live' && e.expiresAt > clock.now() ? e : null
  }
  return {
    put(id, v, ttlMs) {
      while (items.size >= cap) {
        const oldest = items.keys().next().value
        if (oldest === undefined) break
        items.delete(oldest)
      }
      items.set(id, { v, expiresAt: clock.now() + ttlMs, state: 'live' })
    },
    get: (id) => liveOne(id)?.v ?? null,
    update(id, v) {
      const e = items.get(id)
      if (e) e.v = v
    },
    place() {},
    claim(id, _action, _pressKey, effect) {
      const e = liveOne(id)
      if (!e) return false
      if (effect) throw new Error('a claim with a row change needs the message store')
      e.state = 'claimed'
      return true
    },
    finish(id) {
      const e = items.get(id)
      if (e && e.state === 'claimed') e.state = 'done'
    },
    revive(id, v) {
      const e = items.get(id)
      if (e && e.state === 'claimed') Object.assign(e, { v, state: 'live' })
    },
    state(id) {
      const e = items.get(id)
      if (!e || (e.state === 'live' && e.expiresAt <= clock.now())) return 'gone'
      return e.state === 'live' ? 'live' : 'used'
    },
    drop: (id) => void items.delete(id),
    live: () => [...items.keys()].filter((id) => liveOne(id) !== null),
  }
}

// `read` checks a stored payload and returns it, or null when it is not one of this kind (then it counts as expired).
export function durablePending<T>(messages: MessagesStore, kind: ButtonKind, clock: Clock, read: (raw: unknown) => T | null, cap = Infinity, log: (line: string) => void = () => {}): PendingStore<T> {
  const safe = <R>(what: string, fallback: R, run: () => R): R => {
    try {
      return run()
    } catch (e) {
      log(`buttons (${kind}): ${what} failed: ${e instanceof Error ? e.message : String(e)}`)
      return fallback
    }
  }
  const row = (id: string): ButtonRow | null => messages.buttonBy(kind, id)
  const liveRow = (id: string): ButtonRow | null => {
    const b = row(id)
    return b && b.state === 'live' && b.expiresAt > clock.now() ? b : null
  }
  return {
    put(id, v, ttlMs, place = {}) {
      safe('put', undefined, () => {
        const now = clock.now()
        if (cap !== Infinity) {
          const live = messages.liveButtons(kind)
          for (const old of live.slice(0, Math.max(0, live.length - cap + 1))) messages.voidButton(old.id, now)
        }
        messages.button({ kind, ref: id, messageId: place.messageId ?? null, dm: place.dm === true, inboxId: place.inboxId ?? null, outboxId: null, payload: v, expiresAt: now + ttlMs }, now)
      })
    },
    get: (id) => safe('get', null, () => {
      const b = liveRow(id)
      return b ? read(b.payload) : null
    }),
    update(id, v) {
      safe('update', undefined, () => {
        const b = liveRow(id)
        if (b) messages.updateButton(b.id, v, clock.now())
      })
    },
    place(id, place) {
      safe('place', undefined, () => {
        const b = liveRow(id)
        if (b && place.messageId != null) messages.placeButton(b.id, place.messageId, place.dm === true, clock.now())
      })
    },
    claim(id, action, pressKey, effect) {
      const b = safe('claim', null, () => liveRow(id))
      if (!b) return false
      // A throw of the effect undoes the claim and is the caller's to see.
      const won = messages.claim(b.id, action, pressKey, clock.now(), effect)
      if (won) crashPoint('press:after-claim')
      return won
    },
    finish(id, result) {
      safe('finish', undefined, () => {
        const b = row(id)
        if (b && b.state === 'claimed') messages.finishButton(b.id, result, clock.now())
      })
    },
    revive(id, v) {
      safe('revive', undefined, () => {
        const b = row(id)
        if (b && b.state === 'claimed') messages.reviveButton(b.id, v, clock.now())
      })
    },
    state: (id) => safe('state', 'gone' as const, () => {
      const b = row(id)
      if (!b) return 'gone'
      if (b.state === 'live') return b.expiresAt > clock.now() ? 'live' : 'gone'
      return b.state === 'claimed' || b.state === 'done' ? 'used' : 'gone'
    }),
    drop(id) {
      safe('drop', undefined, () => {
        const b = row(id)
        if (b) messages.voidButton(b.id, clock.now())
      })
    },
    live: () => safe('live', [], () => messages.liveButtons(kind).filter((b) => b.expiresAt > clock.now()).map((b) => b.ref)),
  }
}
