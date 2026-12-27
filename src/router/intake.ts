// The intake: every chat update gets a unique key and is written to the message store (messages.db) before anything else
// happens to it. Mode "off": no store, no file. Mode "shadow": the store keeps every update the adapter lets through, and
// what the owner sees does not change. The adapter calls `intake` for each update, and the router calls `settle` with the
// keys once the update has been handed on.
import { openMessages } from '../adapters/messages-sqlite.ts'
import { next } from '../brain/inbox.ts'
import type { IntakeItem, IntakeVerdict, MessagesStore } from '../brain/messages-types.ts'
import type { IntakeFn } from '../brain/chat-types.ts'

export type IntakeMode = 'off' | 'shadow'

export type IntakeDeps = {
  now: () => number
  log: (msg: string) => void
  // Tells the owner in the chat: one notice for a bad item.
  notice: (text: string) => void
  // Says that there is a disk problem (the router stops right after it, so this must not need the network).
  alert: (text: string) => void
  // Stops the router at once: an update that could not be stored must not be confirmed to the chat app. Called once.
  fatal: (reason: string) => void
}

export type Intake = { intake: IntakeFn; settle: (keys: string[]) => void; close: () => void }

export const BAD_ITEM_NOTICE = 'I could not store this message; send it again.'

// SQLite result codes that mean the disk or the file is at fault: READONLY 8, IOERR 10, CORRUPT 11, FULL 13, CANTOPEN 14,
// NOTADB 26. The low byte of errcode is the code.
const DISK_CODES: ReadonlySet<number> = new Set([8, 10, 11, 13, 14, 26])

// The rows that have ended: nothing more happens to them.
const SETTLED: ReadonlySet<string> = new Set(['handed', 'refused', 'expired', 'dropped', 'done', 'merged'])

function isDiskError(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null | undefined)?.errcode
  return typeof code === 'number' && DISK_CODES.has(code & 0xff)
}

function reasonOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// The store in the state folder, or null when the mode is "off" (then no file is made and nothing is called).
export function openIntake(
  mode: IntakeMode,
  stateDir: string,
  opts: { redact?: (s: string) => string; now?: () => number } = {},
): MessagesStore | null {
  if (mode === 'off') return null
  return openMessages(stateDir, { next, ...opts })
}

// The same item with no text, no reply and no album: what is kept of an item the store could not take as it is.
function minimalOf(item: IntakeItem): IntakeItem {
  if (item.kind === 'press') {
    return { kind: 'press', intakeKey: item.intakeKey, press: { ...item.press, data: '' } }
  }
  const i = item.inbound
  return {
    kind: item.kind,
    intakeKey: item.intakeKey,
    albumKey: null,
    inbound: {
      kind: 'unsupported', messageId: i.messageId, text: '', replyToId: null, replyToText: null, replyQuoted: false,
      forwarded: false, from: '', fromId: i.fromId, chat: i.chat,
    },
  }
}

export function makeIntake(store: MessagesStore, deps: IntakeDeps): Intake {
  // Intake key to row id, for the items that were handled and are not settled yet.
  const rows = new Map<string, number>()
  // Set at the first disk problem: from then on nothing is handled.
  let broken = false

  function diskFailure(key: string, e: unknown): 'drop' {
    deps.log(`intake: disk error on ${key}: ${reasonOf(e)}`)
    if (!broken) {
      broken = true
      deps.alert('Message storage failed: updates are not being stored. Check the disk.')
      deps.fatal(`intake: disk error: ${reasonOf(e)}`)
    }
    return 'drop'
  }

  // A bad item: a minimal row with the same key is kept and refused, the owner gets one notice, and the update is not handled.
  function badItem(item: IntakeItem, e: unknown): 'drop' {
    const key = item.intakeKey
    deps.log(`intake: bad item ${key}: ${reasonOf(e)}`)
    try {
      const v: IntakeVerdict = store.intake(minimalOf(item), deps.now())
      store.apply(v.id, { event: { t: 'prepared' } }, deps.now())
      store.apply(v.id, { event: { t: 'refuse', reason: 'bad item' } }, deps.now())
    } catch (e2) {
      if (isDiskError(e2)) return diskFailure(key, e2)
      deps.log(`intake: minimal row for ${key} not kept: ${reasonOf(e2)}`)
    }
    deps.notice(BAD_ITEM_NOTICE)
    return 'drop'
  }

  function intake(item: IntakeItem): 'handle' | 'drop' {
    if (broken) return 'drop'
    const key = item.intakeKey
    let v: IntakeVerdict
    try {
      v = store.intake(item, deps.now())
    } catch (e) {
      return isDiskError(e) ? diskFailure(key, e) : badItem(item, e)
    }
    if (v.settled && !v.fresh) {
      deps.log(`intake: duplicate ${key}, already settled`)
      return 'drop'
    }
    rows.set(key, v.id)
    return 'handle'
  }

  function settleRow(id: number): void {
    const now = deps.now()
    let row = store.get(id)
    if (row === null || SETTLED.has(row.state)) return
    if (row.state === 'received') {
      store.apply(id, { event: { t: 'prepared' } }, now)
      row = store.get(id)
    }
    if (row?.state === 'prepared' || row?.state === 'routed') {
      store.apply(id, { event: { t: 'done', outcome: 'shadow' } }, now)
    } else if (row?.state === 'waiting') {
      // A queued message: its session is starting. It ends here as shadow; the queue in the router still delivers it.
      store.apply(id, { event: { t: 'drop' }, set: { outcome: 'shadow' } }, now)
    }
  }

  // Never throws: a failed settle is logged and ignored, a disk failure is handled as in intake.
  function settle(keys: string[]): void {
    for (const key of keys) {
      const id = rows.get(key)
      if (id === undefined) continue
      rows.delete(key)
      if (broken) continue
      try {
        settleRow(id)
      } catch (e) {
        if (isDiskError(e)) {
          diskFailure(key, e)
        } else {
          deps.log(`intake: settle of ${key} failed, ignored: ${reasonOf(e)}`)
        }
      }
    }
  }

  return { intake, settle, close: () => store.close() }
}
