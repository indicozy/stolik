// The intake: every chat update gets a unique key and is written to the message store (messages.db) before anything else
// happens to it. Mode "off": no store, no file. Mode "shadow": the store keeps every update the adapter lets through, and
// what the owner sees does not change. The adapter calls `intake` for each update, the router notes what becomes of it, and
// calls `settle` with its keys when it is done with it.
import { openMessages, StateError } from '../adapters/messages-sqlite.ts'
import { atRestart, next } from '../brain/inbox.ts'
import type {
  InboxRow, IntakeItem, IntakeVerdict, MessagesStore, PreparedMessage, SessionRef, StoredFile, WaitReason,
} from '../brain/messages-types.ts'
import type { Outcome } from './outcome.ts'
import type { Inbound, IntakeFn } from '../brain/chat-types.ts'
import { crashPoint } from './crashpoint.ts'

// shadow: what happens to each update is only written down. on: a start also goes on with what the last run left open.
// keep: as on, and a message that cannot be delivered now waits for its session (dispatch.ts) instead of being refused.
export type IntakeMode = 'off' | 'shadow' | 'on' | 'keep'

// An open row at start, after the restart was noted on it, and what is to be done with it.
export type Recovered = { row: InboxRow; action: ReturnType<typeof atRestart> }

export type IntakeDeps = {
  now: () => number
  log: (msg: string) => void
  // Tells the owner in the chat: one notice for a bad item.
  notice: (text: string) => void
  // Says that there is a disk problem (the router stops right after it, so this must not need the network).
  alert: (text: string) => void
  // Stops the router at once: an update that could not be stored must not be confirmed to the chat app. Called once.
  fatal: (reason: string) => void
  // Mode "keep": whether the router is locked now. Must be right also before the router has started.
  locked?: () => boolean
}

export type Intake = {
  intake: IntakeFn
  // What the session gets is known (the file is here, the voice note is text).
  notePrepared: (keys: readonly string[], p: PreparedMessage) => void
  // The side effect about to run for the update, named as the next start reads it (see atRestart in brain/inbox.ts).
  noteStep: (keys: readonly string[], step: string, target?: SessionRef) => void
  // The files on disk for the update, and the raw transcript of a voice note once it is made.
  noteFiles: (keys: readonly string[], files: StoredFile[], transcriptRaw?: string | null) => void
  // How the message ended, or what it waits for (see outcome.ts).
  noteOutcome: (keys: readonly string[], outcome: Outcome, f: OutcomeNote) => void
  settle: (keys: string[]) => void
  endOldRows: () => number
  // Whether a start goes on with the rows of the last run.
  replays: boolean
  // Whether a message that cannot be delivered now is kept and sent when it can be (dispatch.ts).
  keeps: boolean
  // Claims the open rows of the last run (an update sent again is then known) and says what each one needs. A tap is never
  // done again: it ends here.
  // A gap (another version ran in between, see replay.ts) is passed to atRestart: an open row is then not sent by itself.
  recover: (gap: boolean) => Recovered[]
  // The message store itself, for the replay check (hasRowIn).
  messages: MessagesStore
  // The whole album, kept on its first row before the rows of the other files end in it.
  noteAlbum: (keys: readonly string[], m: Inbound) => void
  // Whether the message of these rows came in during a lock (lockMarked over its rows).
  lockedIn: (keys: readonly string[]) => boolean
  noteWait: (id: number, reason: WaitReason) => void
  // The id of the row of an update that is being handled, or null.
  rowOf: (keys: readonly string[]) => number | null
  // Whether the update of this row is still being handled (its `settle` has not come). A row that waits is not put back
  // into the queue before that: the end of its first handling would take it for a message without an outcome.
  busy: (id: number) => boolean
  // The owner has been told about the row.
  noteAsked: (id: number) => void
  close: () => void
}

// The reasons outcome.ts gives for a message that waits, as the store keeps them.
export const WAIT_STARTING = 'session starting'
export const WAIT_CHOICE = 'waiting for a session choice'
export const WAIT_HELD = 'held by gate'
// Mode "keep": the session cannot take the message now, and it goes on when the session is back (dispatch.ts).
export const WAIT_NOT_CONNECTED = 'kept: not connected'
// Mode "keep": a failure the owner ends with Retry / Drop (spawn.ts, deliver.ts).
export const WAIT_START_FAILED = 'kept: start failed'
export const WAIT_TRANSCRIPTION = 'kept: transcription failed'
export const WAIT_DOWNLOAD = 'kept: download failed'
// Mode "keep": the router is locked, the owner sends too fast, or the quota does not allow a start by itself.
export const WAIT_LOCKED = 'kept: locked'
export const WAIT_RATE = 'kept: rate limit'
export const WAIT_QUOTA = 'kept: quota'
const WAITS: Record<string, WaitReason> = {
  [WAIT_STARTING]: 'starting', [WAIT_CHOICE]: 'needs-choice', [WAIT_HELD]: 'held', [WAIT_NOT_CONNECTED]: 'not-connected',
  [WAIT_START_FAILED]: 'start-failed', [WAIT_TRANSCRIPTION]: 'transcription-failed', [WAIT_DOWNLOAD]: 'download-failed',
  [WAIT_LOCKED]: 'locked', [WAIT_RATE]: 'rate-limit', [WAIT_QUOTA]: 'quota',
}
// The wait a `queued` outcome with this reason stands for, as the store names it.
export function waitOf(reason: string): WaitReason | undefined {
  return WAITS[reason]
}
// Waits that begin where the row is: nothing was routed, so the row is not moved on first.
const FAILURES: ReadonlySet<WaitReason> = new Set<WaitReason>(['start-failed', 'transcription-failed', 'download-failed', 'locked', 'rate-limit'])

// The outcome of a row that was open when the router stopped.
const CUT_OFF = 'restart'

const NO_TARGET: SessionRef = { agent: 'claude', name: '', cwd: '', backendSessionId: null, spawnToken: null, key: null }

// What an outcome says beside its name. `content` is what a starting session is to get; `repeat` marks a second hand-over.
// `detail` is kept with a wait (the addon that holds the message).
export type OutcomeNote = { reason?: string; target?: SessionRef; content?: string; repeat?: boolean; detail?: string }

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

// The one rule for the mark of a lock (`lockedIn` of chat-types.ts) where rows are joined or merged, as for the files of an
// album or a message and its edits: the joined message is one of a lock when ANY of its parts is. Every place that builds
// one message from several rows or payloads asks here, so the mark cannot be lost on the way.
export function lockMarked(parts: Iterable<unknown>): boolean {
  for (const p of parts) if (typeof p === 'object' && p !== null && (p as { lockedIn?: unknown }).lockedIn === true) return true
  return false
}

export function makeIntake(store: MessagesStore, deps: IntakeDeps, mode: IntakeMode = 'shadow'): Intake {
  // Intake key to row id, for the items that were handled and are not settled yet.
  const rows = new Map<string, number>()
  // The rows whose update is being handled: from intake to settle.
  const flowing = new Set<number>()
  // Set at the first disk problem: from then on nothing is handled.
  let broken = false

  // A key leaves the map: its row is not being handled any more either. Every place that drops a key goes through here,
  // so `flowing` cannot keep the id of a row that has ended.
  function forget(key: string): void {
    const id = rows.get(key)
    if (id !== undefined) flowing.delete(id)
    rows.delete(key)
  }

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

  function intake(given: IntakeItem): 'handle' | 'drop' {
    if (broken) return 'drop'
    // Mode "keep": a message that comes in while the router is locked is marked in the row's first write, so it is known
    // as one of a lock however late it is handled, also after a kill (handlers/inbound.ts).
    const item: IntakeItem = mode === 'keep' && given.kind !== 'press' && deps.locked?.() === true
      ? { ...given, inbound: { ...given.inbound, lockedIn: true } }
      : given
    const key = item.intakeKey
    let v: IntakeVerdict
    try {
      crashPoint('intake:before-insert')
      v = store.intake(item, deps.now())
      crashPoint('intake:after-insert')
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
    flowing.add(v.id)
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
      forget(key)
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
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || SETTLED.has(row.state)) return
      if (row.state === 'received') store.apply(id, { event: { t: 'prepared' }, set: { prepared: p } }, deps.now())
      else store.patch(id, { prepared: p }, deps.now())
    })
  }

  function noteStep(keys: readonly string[], step: string, target?: SessionRef): void {
    guarded(keys, `step ${step}`, () => {
      const id = leadRow(keys)
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || SETTLED.has(row.state)) return
      if (target) {
        moveTo(id, 'routed', target)
        store.patch(id, { target }, deps.now())
      }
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

  function noteOutcome(keys: readonly string[], outcome: Outcome, f: OutcomeNote): void {
    guarded(keys, `outcome ${outcome}`, () => {
      const id = leadRow(keys)
      if (id === null) return
      const target = f.target ?? NO_TARGET
      const wait = outcome === 'queued' ? WAITS[f.reason ?? ''] : undefined
      if (outcome === 'delivered') {
        if (moveTo(id, 'routed', target)?.state === 'routed') store.apply(id, { event: { t: 'handed', repeat: f.repeat === true } }, deps.now())
      } else if (outcome === 'queued') {
        if (wait === undefined) throw new Error(`no wait reason for "${f.reason}"`)
        if (FAILURES.has(wait)) {
          failed(id, wait, f)
          return
        }
        moveTo(id, wait === 'needs-choice' ? 'prepared' : 'routed', target)
        if (wait === 'starting') {
          const m = store.get(id)?.payload
          store.patch(id, {
            spawnToken: f.target?.spawnToken ?? null,
            ...(f.content !== undefined && m && !('pressId' in m) ? { payload: { ...m, text: f.content } } : {}),
          }, deps.now())
        }
        if (wait === 'quota' && f.target) store.patch(id, { target: f.target }, deps.now())
        if (wait === 'not-connected') {
          // The row names the session it waits for. No hand-over was made, so the step of one that was begun goes: a start
          // must not take the message for a possible repeat.
          if (f.target) store.patch(id, { target: f.target }, deps.now())
          store.setStep(id, null, deps.now())
        }
        store.wait(id, wait, f.detail ?? f.target?.name ?? null, deps.now())
        // The command that asked for the start has done its part: from here the message only waits for the session.
        if (wait === 'starting') store.setStep(id, 'spawn', deps.now())
      } else if (outcome === 'command' || outcome === 'addon') {
        endRow(id, 'done', f.reason ? `${outcome}: ${f.reason}` : outcome)
      } else {
        endRow(id, 'refuse', f.reason ? `${outcome}: ${f.reason}` : outcome)
      }
      const state = store.get(id)?.state
      if (state !== undefined && SETTLED.has(state) && keys[0] !== undefined) forget(keys[0])
    })
  }

  // A failure the owner ends with a tap. A start that failed keeps the folder and the rights it was meant for, and the text
  // the session was to get, so Retry starts the same thing.
  function failed(id: number, wait: WaitReason, f: OutcomeNote): void {
    const now = deps.now()
    if (wait === 'start-failed') {
      if (store.get(id)?.state === 'received') store.apply(id, { event: { t: 'prepared' } }, now)
      const row = store.get(id)
      if (row?.state === 'waiting' && row.reason === 'needs-choice' && f.target) store.apply(id, { event: { t: 'routed', target: f.target } }, now)
      const m = store.get(id)?.payload
      store.patch(id, {
        ...(f.target ? { target: f.target } : {}),
        ...(f.content !== undefined && m && !('pressId' in m) ? { payload: { ...m, text: f.content } } : {}),
      }, now)
    }
    // A routed row fails its start by way of the start it was to get: the state rules know no other way there.
    if (wait === 'start-failed' && store.get(id)?.state === 'routed') store.wait(id, 'starting', f.target?.name ?? null, now)
    // The words of the failure's question are kept with the wait when the caller gives them (keepFailed).
    store.wait(id, wait, f.detail ?? f.target?.name ?? null, now)
  }

  // The router is done with an update: a row that waits stays open with its reason, and any other row ends here.
  function settle(keys: string[]): void {
    for (const key of keys) {
      const id = rows.get(key)
      if (id !== undefined) flowing.delete(id)
    }
    guarded(keys, 'the end', () => {
      const id = leadRow(keys)
      const row = id === null ? null : store.get(id)
      if (id === null || row === null || row.state === 'waiting') return
      if (keys[0] !== undefined) forget(keys[0])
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
        deps.log(`intake: open at the last stop: ${r.intakeKey} ${r.state}${r.reason ? ` (${r.reason})` : ''}, would be: ${r.kind === 'press' ? 'interrupted' : atRestart(r, deps.now(), false)}`)
        endRow(r.id, 'done', CUT_OFF)
      }
    })
    return old.length
  }

  function recover(gap: boolean): Recovered[] {
    const out: Recovered[] = []
    for (const row of store.open()) {
      guarded([row.intakeKey], 'the restart', () => {
        if (row.kind === 'press') {
          endRow(row.id, 'done', 'interrupted')
          out.push({ row, action: 'interrupted' })
          return
        }
        const now = deps.now()
        const action = atRestart(row, now, gap)
        rows.set(row.intakeKey, row.id)
        out.push({ row: store.apply(row.id, { event: { t: 'restart', now, gap } }, now), action })
      })
    }
    return out
  }

  function lockedIn(keys: readonly string[]): boolean {
    try {
      return lockMarked(keys.map((k) => rows.get(k)).map((id) => (id === undefined ? null : store.get(id)?.payload)))
    } catch (e) {
      // Not readable: the stricter side.
      deps.log(`intake: lock mark not read: ${reasonOf(e)}`)
      return true
    }
  }

  function noteAlbum(keys: readonly string[], m: Inbound): void {
    guarded(keys, 'the album', () => {
      const id = keys[0] === undefined ? undefined : rows.get(keys[0])
      // The joined message is the adapter's object: the mark of a lock is on the rows, so it is put on here.
      if (lockedIn(keys) || lockMarked([m])) m.lockedIn = true
      if (id !== undefined) store.patch(id, { payload: m }, deps.now())
    })
  }

  function noteWait(id: number, reason: WaitReason): void {
    guarded([`row ${id}`], `wait ${reason}`, () => store.wait(id, reason, null, deps.now()))
  }

  function noteAsked(id: number): void {
    guarded([`row ${id}`], 'the notice', () => { store.patch(id, { askedAt: deps.now() }, deps.now()) })
  }

  const rowOf = (keys: readonly string[]): number | null => (keys[0] === undefined ? null : rows.get(keys[0]) ?? null)
  return { replays: mode === 'on' || mode === 'keep', keeps: mode === 'keep', rowOf, busy: (id: number) => flowing.has(id), messages: store, recover, noteAlbum, lockedIn, noteWait, noteAsked, intake, notePrepared, noteStep, noteFiles, noteOutcome, settle, endOldRows, close: () => store.close() }
}
