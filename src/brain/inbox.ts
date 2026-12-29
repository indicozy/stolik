// The state rules of the message inbox: which change a row may take, the 10-minute rule and what a row does at start.
// Pure: no I/O. The store applies the answer; the types are in messages-types.ts.
import type { InboxEvent, InboxNext, InboxRow, InboxState, InboxStep, InboxView, WaitReason } from './messages-types.ts'

export const AUTO_DELIVER_MS = 10 * 60_000
export const ASK_EXPIRE_MS = 24 * 60 * 60_000
// A row that waits for a failure (Retry / Drop) and whose question never went out ends this long after its receipt: neither
// the row nor its kept audio stays for ever. No other row ends without having been asked about.
export const UNASKED_EXPIRE_MS = 2 * ASK_EXPIRE_MS
export const UNASKED_ENDS: ReadonlySet<WaitReason> = new Set<WaitReason>(['start-failed', 'transcription-failed', 'download-failed'])

// Commands that only read: running them again at start changes nothing.
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set(['/list', '/help', '/usage', '/profiles'])

const SETTLED: ReadonlySet<InboxState> = new Set(['handed', 'refused', 'expired', 'dropped', 'done', 'merged'])

// Reasons a wait event may set, per state it can start from.
const WAIT_FROM_RECEIVED: ReadonlySet<WaitReason> = new Set(['download-failed', 'transcription-failed', 'locked', 'rate-limit'])
// A start may be refused before it begins, and a file may fail after the text was prepared (mode "keep").
const WAIT_FROM_PREPARED: ReadonlySet<WaitReason> = new Set(['locked', 'rate-limit', 'needs-choice', 'start-failed', 'download-failed', 'transcription-failed'])
const WAIT_FROM_ROUTED: ReadonlySet<WaitReason> = new Set([
  'starting', 'not-connected', 'backend-down', 'quota', 'held', 'needs-choice', 'download-failed', 'transcription-failed',
])
// A wait on a waiting row may replace its reason by one of these.
const WAIT_REPLACE: ReadonlySet<WaitReason> = new Set([
  'locked', 'rate-limit', 'needs-choice', 'held', 'not-connected', 'backend-down', 'quota', 'download-failed', 'transcription-failed',
])
// Reasons that only the owner's tap ends: a wait does not replace them.
const TAP_ONLY: ReadonlySet<WaitReason> = new Set(['start-failed', 'transcription-failed', 'download-failed', 'stale', 'interrupted'])
// Reasons that show the owner buttons: a restart leaves them as they are.
const OWNER_ENDS: ReadonlySet<WaitReason> = new Set([...TAP_ONLY, 'needs-choice', 'held'])
// Reasons that end by themselves: a resume may move the row on (only within the 10-minute rule).
const RESUMABLE: ReadonlySet<WaitReason> = new Set(['starting', 'not-connected', 'locked', 'rate-limit', 'quota', 'backend-down'])

// Whether a row may be delivered by itself: within 10 minutes of receipt, or once the owner has said send now.
export function mayAutoDeliver(row: Pick<InboxRow, 'receivedAt' | 'lateOk' | 'askedAt'>, now: number): boolean {
  if (row.lateOk) return true
  if (row.askedAt !== null) return false
  return now - row.receivedAt < AUTO_DELIVER_MS
}

// What an open row becomes at start. A row that waits for the owner's tap keeps its own question. A row the owner sent on
// (late_ok) has no age limit, but after a gap (another build ran in between) nothing goes on by itself.
export function atRestart(
  row: Pick<InboxRow, 'state' | 'reason' | 'step' | 'receivedAt' | 'kind' | 'lateOk'> & { payload?: unknown },
  now: number,
  gap: boolean,
): 'replay' | 'redeliver-labelled' | 'await-spawn' | 'stale' | 'interrupted' | 'keep-waiting' {
  // A message that came in during a lock (the mark in its payload) and that the owner has not sent on is chosen by that
  // mark, whatever its age and also over a gap: it never becomes stale. It keeps waiting as locked, or it is handled again,
  // which makes it wait as locked (handlers/inbound.ts). Either way the owner gets the question of the lock, with the
  // stored content, and not the general one.
  const p = row.payload
  const marked = !row.lateOk && typeof p === 'object' && p !== null && (p as { lockedIn?: unknown }).lockedIn === true
  if (marked && row.state === 'waiting' && row.reason === 'locked') return 'keep-waiting'
  if (marked && row.state === 'received' && row.step === null) return 'replay'
  if (row.state === 'waiting' && row.reason !== null && OWNER_ENDS.has(row.reason)) return 'keep-waiting'
  const step = row.step
  if (step !== null) {
    const readOnly = step.startsWith('command:') && READ_ONLY_COMMANDS.has(step.slice('command:'.length))
    const deliver = step === 'deliver' && row.kind !== 'press'
    if (!readOnly && !deliver && step !== 'spawn') return 'interrupted'
  }
  if (gap || (!row.lateOk && now - row.receivedAt >= AUTO_DELIVER_MS)) return 'stale'
  if (step === 'deliver') return 'redeliver-labelled'
  if (step === 'spawn') return 'await-spawn'
  if (step !== null) return 'replay'
  return row.state === 'waiting' ? 'keep-waiting' : 'replay'
}

const refused = (why: string): InboxStep => ({ ok: false, why })
const to = (state: InboxState, reason: WaitReason | null = null): InboxStep =>
  ({ ok: true, state, reason, settled: SETTLED.has(state) })

// Where a waiting row goes on: the furthest point whose data is in the row. A voice note without its transcript is prepared
// again, a message without a target is routed again.
function goOn(row: InboxView): InboxStep {
  if (row.prepared === null) return to('received')
  return to(row.target === null ? 'prepared' : 'routed')
}

function wait(row: InboxView, reason: WaitReason): InboxStep {
  switch (row.state) {
    case 'received':
      return WAIT_FROM_RECEIVED.has(reason) ? to('waiting', reason) : refused(`received cannot wait for ${reason}`)
    case 'prepared':
      return WAIT_FROM_PREPARED.has(reason) ? to('waiting', reason) : refused(`prepared cannot wait for ${reason}`)
    case 'routed':
      return WAIT_FROM_ROUTED.has(reason) ? to('waiting', reason) : refused(`routed cannot wait for ${reason}`)
    case 'waiting': {
      const cur = row.reason
      if (cur === null || TAP_ONLY.has(cur)) return refused(`waiting(${cur}) waits for a tap`)
      if (cur === 'starting' && reason === 'start-failed') return to('waiting', reason)
      if (!WAIT_REPLACE.has(reason) || reason === cur) return refused(`waiting(${cur}) cannot change to ${reason}`)
      return to('waiting', reason)
    }
    default:
      return refused(`${row.state} cannot wait`)
  }
}

function restart(row: InboxView, e: Extract<InboxEvent, { t: 'restart' }>): InboxStep {
  const outcome = atRestart(row, e.now, e.gap)
  switch (outcome) {
    case 'interrupted':
      return to('waiting', 'interrupted')
    case 'stale':
      return to('waiting', 'stale')
    case 'await-spawn':
      return row.state === 'routed' ? to('waiting', 'starting') : to(row.state, row.reason)
    default:
      return to(row.state, row.reason)
  }
}

function transition(row: InboxView, e: InboxEvent, now: number): InboxStep {
  if (SETTLED.has(row.state)) return refused(`${row.state} is settled`)
  switch (e.t) {
    case 'prepared':
      return row.state === 'received' ? to('prepared') : refused(`${row.state} cannot be prepared`)
    case 'routed':
      if (typeof e.target !== 'object' || e.target === null) return refused('no target')
      if (row.state === 'prepared') {
        // Over 10 minutes the owner decides: the row waits as stale with Send now / Drop.
        return mayAutoDeliver(row, now) ? to('routed') : to('waiting', 'stale')
      }
      if (row.state === 'waiting' && row.reason === 'needs-choice') return to('routed')
      return refused(`${row.state} cannot be routed`)
    case 'handed':
      if (row.state !== 'routed') return refused(`${row.state} cannot be handed`)
      if (row.kind === 'press') return refused('a press is never handed')
      // A fact, whatever the age: refusing it would send the message again.
      return to('handed')
    case 'wait':
      return wait(row, e.reason)
    case 'resume':
      if (row.state !== 'waiting' || row.reason === null || !RESUMABLE.has(row.reason)) {
        return refused(`${row.state} cannot resume`)
      }
      return mayAutoDeliver(row, now) ? goOn(row) : refused('older than 10 minutes without late_ok')
    case 'send-now':
      return row.state === 'waiting' ? goOn(row) : refused(`${row.state} cannot be sent now`)
    case 'drop':
      return row.state === 'waiting' ? to('dropped') : refused(`${row.state} cannot be dropped`)
    case 'refuse':
      return row.state === 'prepared' ? to('refused') : refused(`${row.state} cannot be refused`)
    case 'done':
      return row.state === 'prepared' || row.state === 'routed' ? to('done') : refused(`${row.state} cannot be done`)
    case 'merge':
      return (row.state === 'received' || row.state === 'waiting') && row.kind === 'message' ? to('merged') : refused(`${row.state} cannot be merged`)
    case 'expire':
      if (row.state !== 'waiting') return refused('nothing was asked')
      if (row.askedAt === null) {
        // Only a failure that a tap alone can end, and only when its question could not be sent for two days.
        const failure = row.reason !== null && UNASKED_ENDS.has(row.reason)
        return failure && now - row.receivedAt >= UNASKED_EXPIRE_MS ? to('expired') : refused('nothing was asked')
      }
      return now - row.askedAt >= ASK_EXPIRE_MS ? to('expired') : refused('not 24 hours since the ask')
    case 'restart':
      return restart(row, e)
    default:
      return refused('unknown event')
  }
}

// The state function. Never throws: an event it does not know is refused.
export const next: InboxNext = (row, e, now) => {
  try {
    return transition(row, e, now)
  } catch {
    return refused('malformed event')
  }
}
