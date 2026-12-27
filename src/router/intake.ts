// The intake: every chat update gets a unique key and is written to the message store (messages.db) before anything else
// happens to it. Mode "off": no store, no file. Mode "shadow": the store keeps every update the adapter lets through, and
// what the owner sees does not change. The adapter calls `intake` for each update, the router notes what becomes of it, and
// calls `settle` with its keys when it is done with it.
import { openMessages, StateError } from '../adapters/messages-sqlite.ts'
import { next } from '../brain/inbox.ts'
import type {
  InboxRow, IntakeItem, IntakeVerdict, MessagesStore, PreparedMessage, SessionRef, StoredFile, WaitReason,
} from '../brain/messages-types.ts'
import type { Outcome } from './outcome.ts'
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

export type Intake = {
  intake: IntakeFn
  // What the session gets is known (the file is here, the voice note is text).
  notePrepared: (keys: readonly string[], p: PreparedMessage) => void
  // The side effect about to run for the update, named as the next start reads it (see atRestart in brain/inbox.ts).
  noteStep: (keys: readonly string[], step: string) => void
  // The files on disk for the update, and the raw transcript of a voice note once it is made.
  noteFiles: (keys: readonly string[], files: StoredFile[], transcriptRaw?: string | null) => void
  // How the message ended, or what it waits for (see outcome.ts).
  noteOutcome: (keys: readonly string[], outcome: Outcome, f: { reason?: string; target?: SessionRef }) => void
  settle: (keys: string[]) => void
  endOldRows: () => number
  close: () => void
}

// The reasons outcome.ts gives for a message that waits, as the store keeps them.
export const WAIT_STARTING = 'session starting'
export const WAIT_CHOICE = 'waiting for a session choice'
export const WAIT_HELD = 'held by gate'
const WAITS: Record<string, WaitReason> = { [WAIT_STARTING]: 'starting', [WAIT_CHOICE]: 'needs-choice', [WAIT_HELD]: 'held' }

// The outcome of a row that was open when the router stopped.
const CUT_OFF = 'restart'

const NO_TARGET: SessionRef = { agent: 'claude', name: '', cwd: '', backendSessionId: null, spawnToken: null, key: null }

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
    if (!v.fresh && rows.has(key)) {
      deps.log(`intake: duplicate ${key}, already being handled`)
      return 'drop'
    }
    if (!v.fresh && v.settled) {
      // The last run ended before it was done with this update, so the chat app sends it again: it must be handled.
      if (store.get(v.id)?.outcome === CUT_OFF) {
        deps.log(`intake: ${key} was cut off by the last stop, handled again`)
        return 'handle'
      }
      deps.log(`intake: duplicate ${key}, already settled`)
      return 'drop'
    }
    rows.set(key, v.id)
    return 'handle'
  }

  // Runs a change on the rows of an update. Never throws: a failure is logged and ignored, a disk failure is handled as in
  // intake.
  function guarded(keys: readonly string[], what: string, change: () => void): void {
    if (broken) return
    try {
      change()
    } catch (e) {
      if (isDiskError(e)) diskFailure(keys[0] ?? '', e)
      else deps.log(`intake: ${what} of ${keys[0]} not kept: ${reasonOf(e)}`)
    }
  }

  // The row of an update. An album has one row per file: the first leads, and the others end in it.
  function leadRow(keys: readonly string[]): number | null {
    const [lead, ...rest] = keys
    const id = lead === undefined ? undefined : rows.get(lead)
    if (id === undefined) return null
    for (const key of rest) {
      const other = rows.get(key)
      if (other === undefined) continue
      if (store.get(other)?.state === 'received') store.apply(other, { event: { t: 'merge', into: id } }, deps.now())
      rows.delete(key)
    }
    return id
  }

  // Moves a row on to `until`, through the states between. A row the owner's choice or a tap moves on is past its age limit.
  function moveTo(id: number, until: 'prepared' | 'routed', target: SessionRef): InboxRow | null {
    for (let step = 0; step < 6; step++) {
      const row = store.get(id)
      if (row === null || SETTLED.has(row.state) || row.state === until || row.state === 'routed') return row
      const now = deps.now()
      if (row.state === 'received') store.apply(id, { event: { t: 'prepared' } }, now)
      else if (row.state === 'prepared' || row.reason === 'needs-choice') store.apply(id, { event: { t: 'routed', target } }, now)
      else resumeRow(id, now)
    }
    return store.get(id)
  }

  function resumeRow(id: number, now: number): void {
    try {
      store.apply(id, { event: { t: 'resume' } }, now)
    } catch (e) {
      if (!(e instanceof StateError)) throw e
      store.apply(id, { event: { t: 'send-now' } }, now)
    }
  }

  function endRow(id: number, kind: 'done' | 'refuse', outcome: string): void {
    const now = deps.now()
    if (store.get(id)?.state === 'received') store.apply(id, { event: { t: 'prepared' } }, now)
    const state = store.get(id)?.state
    if (state === 'waiting') store.apply(id, { event: { t: 'drop' }, set: { outcome } }, now)
    else if (state === 'prepared' && kind === 'refuse') store.apply(id, { event: { t: 'refuse', reason: outcome } }, now)
    else if (state === 'prepared' || state === 'routed') store.apply(id, { event: { t: 'done', outcome } }, now)
  }

  function notePrepared(keys: readonly string[], p: PreparedMessage): void {
    guarded(keys, 'the prepared text', () => {
      const id = leadRow(keys)
      if (id !== null && store.get(id)?.state === 'received') store.apply(id, { event: { t: 'prepared' }, set: { prepared: p } }, deps.now())
    })
  }

  function noteStep(keys: readonly string[], step: string): void {
    guarded(keys, `step ${step}`, () => {
      const id = leadRow(keys)
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || SETTLED.has(row.state)) return
      store.setStep(id, step, deps.now())
    })
  }

  function noteFiles(keys: readonly string[], files: StoredFile[], transcriptRaw?: string | null): void {
    guarded(keys, 'the files', () => {
      const id = leadRow(keys)
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || SETTLED.has(row.state)) return
      store.patch(id, { files, ...(transcriptRaw === undefined ? {} : { transcriptRaw }) }, deps.now())
    })
  }

  function noteOutcome(keys: readonly string[], outcome: Outcome, f: { reason?: string; target?: SessionRef }): void {
    guarded(keys, `outcome ${outcome}`, () => {
      const id = leadRow(keys)
      if (id === null) return
      const target = f.target ?? NO_TARGET
      const wait = outcome === 'queued' ? WAITS[f.reason ?? ''] : undefined
      if (outcome === 'delivered') {
        if (moveTo(id, 'routed', target)?.state === 'routed') store.apply(id, { event: { t: 'handed', repeat: false } }, deps.now())
      } else if (outcome === 'queued') {
        if (wait === undefined) throw new Error(`no wait reason for "${f.reason}"`)
        moveTo(id, wait === 'needs-choice' ? 'prepared' : 'routed', target)
        store.wait(id, wait, f.target?.name ?? null, deps.now())
      } else if (outcome === 'command' || outcome === 'addon') {
        endRow(id, 'done', f.reason ? `${outcome}: ${f.reason}` : outcome)
      } else {
        endRow(id, 'refuse', f.reason ? `${outcome}: ${f.reason}` : outcome)
      }
      const state = store.get(id)?.state
      if (state !== undefined && SETTLED.has(state) && keys[0] !== undefined) rows.delete(keys[0])
    })
  }

  // The router is done with an update: a row that waits stays open with its reason, and any other row ends here.
  function settle(keys: string[]): void {
    guarded(keys, 'the end', () => {
      const id = leadRow(keys)
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || row.state === 'waiting') return
      if (keys[0] !== undefined) rows.delete(keys[0])
      if (SETTLED.has(row.state)) return
      if (row.kind !== 'press') deps.log(`intake: ${keys[0]} ended without an outcome`)
      endRow(id, 'done', row.kind === 'press' ? 'tap' : 'none')
    })
  }

  // The rows an earlier run left open. Nothing is sent again in "shadow": they are said in the log and ended.
  function endOldRows(): number {
    const old = store.open()
    guarded(['old rows'], 'the end', () => {
      for (const r of old) {
        deps.log(`intake: open at the last stop: ${r.intakeKey} ${r.state}${r.reason ? ` (${r.reason})` : ''}`)
        endRow(r.id, 'done', CUT_OFF)
      }
    })
    return old.length
  }

  return { intake, notePrepared, noteStep, noteFiles, noteOutcome, settle, endOldRows, close: () => store.close() }
}
