// The shared types of the message ledger (messages.db): the inbox, the outbox and the durable buttons. Types only.
// The state rules are in brain/inbox.ts, the store is adapters/messages-sqlite.ts.
import type { ButtonPress, ChatId, Inbound, MessageId, SendTarget, ThreadId } from './chat-types.ts'
import type { NotifyLevel } from './notify-level.ts'

export type InboxState =
  | 'received' | 'prepared' | 'routed' | 'waiting' | 'handed' | 'read' | 'answered'
  | 'refused' | 'expired' | 'dropped' | 'done' | 'merged'

export type WaitReason =
  | 'starting' | 'not-connected' | 'needs-choice' | 'held' | 'quota' | 'locked' | 'rate-limit'
  | 'transcription-failed' | 'download-failed' | 'start-failed' | 'backend-down' | 'stale' | 'interrupted'

export type InboxKind = 'message' | 'edit' | 'press'

// A session as it is kept on disk: matched to a live one by spawn token, then backend session id, then key. Never by
// folder alone: two sessions in one folder are two targets.
export type SessionRef = {
  agent: 'claude' | 'opencode' | 'pi' | 'opencode-desk'
  name: string
  cwd: string
  backendSessionId: string | null
  spawnToken: string | null
  key: string | null
  // The profile and read-only choice the session was started with. Optional: rows on disk may lack it. A message is only
  // ever started again with these rights, never with the default ones.
  start?: { profile: string; readOnly: boolean }
}

// What a chat adapter hands in before anything else happens to an update. The key is unique per update.
export type IntakeItem =
  | { kind: 'message' | 'edit'; intakeKey: string; inbound: Inbound; albumKey: string | null }
  | { kind: 'press'; intakeKey: string; press: ButtonPress }

// fresh: the key was new. settled: the row of a known key has ended.
export type IntakeVerdict = { fresh: boolean; settled: boolean; id: number }

export type StoredFile = { path: string; rel: string | null; name: string; kind: string }

// What the session gets.
export type PreparedMessage = { body: string; meta: Record<string, string> }

export type InboxRow = {
  id: number
  intakeKey: string
  platform: string
  kind: InboxKind
  convKey: string
  chatId: ChatId
  threadId: ThreadId | null
  messageId: MessageId | null
  albumKey: string | null
  mergedInto: number | null
  editOf: number | null
  payload: Inbound | ButtonPress
  state: InboxState
  reason: WaitReason | null
  step: string | null
  stepAt: number | null
  target: SessionRef | null
  spawnToken: string | null
  prepared: PreparedMessage | null
  files: StoredFile[]
  transcriptRaw: string | null
  isRepeat: boolean
  lateOk: boolean
  askedAt: number | null
  noticeId: MessageId | null
  outcome: string | null
  trace: string | null
  attempts: number
  receivedAt: number
  updatedAt: number
  settledAt: number | null
}

// What can happen to an inbox row. brain/inbox.ts decides the state that follows.
export type InboxEvent =
  | { t: 'prepared' }
  | { t: 'routed'; target: SessionRef }
  | { t: 'handed'; repeat: boolean }
  | { t: 'wait'; reason: WaitReason }
  | { t: 'resume' }
  | { t: 'send-now' }
  | { t: 'drop' }
  | { t: 'refuse'; reason: string }
  | { t: 'done'; outcome: string }
  | { t: 'merge'; into: number }
  | { t: 'expire' }
  | { t: 'restart'; now: number; gap: boolean }

export type InboxStep =
  | { ok: true; state: InboxState; reason: WaitReason | null; settled: boolean }
  | { ok: false; why: string }

export type InboxView = Pick<InboxRow, 'state' | 'reason' | 'step' | 'receivedAt' | 'lateOk' | 'askedAt' | 'kind' | 'prepared' | 'target'>
export type InboxNext = (row: InboxView, e: InboxEvent, now: number) => InboxStep

// The columns a change may set together with its event, in one write.
export type InboxPatch = Partial<Pick<InboxRow,
  'payload' | 'target' | 'spawnToken' | 'prepared' | 'files' | 'transcriptRaw' | 'askedAt' | 'noticeId' | 'outcome' | 'trace' | 'attempts' | 'editOf'>>

// One change of a row. `detail` is the short text kept with a wait.
export type InboxChange = { event: InboxEvent; set?: InboxPatch; detail?: string }

export type OutboxState = 'pending' | 'sending' | 'sent' | 'failed' | 'dropped'
export type PartState = 'pending' | 'sending' | 'sent' | 'unknown' | 'failed' | 'skipped'
export type OutboxSource = 'reply' | 'notify' | 'hook' | 'notice' | 'echo'

export type NewOutboxPart = { kind: 'text' | 'file' | 'photo'; body?: string; path?: string; optional?: boolean }

export type NewOutbox = {
  idemKey: string
  bodyKey: string
  source: OutboxSource
  klass: 'answer' | 'notice'
  session: SessionRef | null
  turn: number | null
  inboxId: number | null
  target: SendTarget
  replyTo: MessageId | null
  format: 'markdown' | null
  level: NotifyLevel
  buttons?: number | null
  // Which outbox mode wrote the row. Only a row written by 'durable' is ever sent from the store: a 'shadow' row stands
  // beside a send the old path made. Absent: not known, and so not sent.
  writer?: 'shadow' | 'durable' | null
  // The kind of the message as the session gave it (the chat log names it). Absent for a notice.
  kind?: 'response' | 'requested' | 'proactive' | null
  parts: NewOutboxPart[]
}

export type OutboxPart = {
  seq: number
  kind: 'text' | 'file' | 'photo'
  body: string | null
  path: string | null
  optional: boolean
  state: PartState
  messageId: MessageId | null
  startedAt: number | null
  sentAt: number | null
  error: string | null
  // An earlier send of this part may have arrived. It stays set, so the next send can say so.
  mayRepeat: boolean
  // The visible id of the part: three symbols the owner sees in the label of the message (`[name-id-mark]`). Made by
  // enqueue, different from every part of the last seven days. Null for a part a build before schema 2 wrote.
  mark: string | null
}

export type OutboxRow = Omit<NewOutbox, 'parts' | 'buttons' | 'writer' | 'kind'> & {
  id: number
  writer: 'shadow' | 'durable' | null
  kind: 'response' | 'requested' | 'proactive' | null
  buttons: number | null
  state: OutboxState
  attempts: number
  nextTryAt: number | null
  lastError: string | null
  createdAt: number
  settledAt: number | null
  parts: OutboxPart[]
}

export type ButtonKind = 'late' | 'retry' | 'run-again' | 'outbox' | 'route' | 'perm' | 'ask' | 'resume' | 'oc' | 'addon' | 'echo'
export type ButtonState = 'live' | 'claimed' | 'done' | 'expired' | 'void'

export type NewButton = {
  kind: ButtonKind
  ref: string
  messageId: MessageId | null
  dm: boolean
  inboxId: number | null
  outboxId: number | null
  payload: unknown
  expiresAt: number
}

export type ButtonRow = NewButton & {
  id: number
  state: ButtonState
  claimedBy: string | null
  pressKey: string | null
  result: string | null
  createdAt: number
  settledAt: number | null
}

// One row of the waits history. `endedBy` is set when the wait ends; an open wait has no end.
export type WaitEnd = 'event' | 'owner' | 'timeout' | 'restart'
export type WaitRecord = {
  id: number
  inboxId: number
  reason: WaitReason
  detail: string | null
  since: number
  endedAt: number | null
  endedBy: WaitEnd | null
}

// The message store (messages.db). Every write is one transaction. Reads return copies.
export interface MessagesStore {
  // Set-aside or damaged files and other things the owner must hear about. Empty on a normal start.
  readonly notices: string[]
  intake(item: IntakeItem, now: number): IntakeVerdict
  get(id: number): InboxRow | null
  // The message row (kind 'message') with this chat message id. Edits and presses share the id and are not returned.
  byMessage(chatId: ChatId, messageId: MessageId): InboxRow | null
  // Whether any row (a message, an edit or a press) has this chat message id and was received in [fromMs, toMs].
  hasRowIn(messageId: MessageId, fromMs: number, toMs: number): boolean
  open(): InboxRow[]
  openFor(convKey: string): InboxRow[]
  // Open rows whose spawn token is this one.
  bySpawnToken(token: string): InboxRow[]
  // Applies one change: the state comes from the next function, the change's columns and the waits history follow in
  // the same transaction. Throws StateError when the next function refuses the change; nothing is written then.
  apply(id: number, change: InboxChange, now: number): InboxRow
  // Sets columns without an event: the state and the waits stay (asked_at when the buttons were shown, notice_id, files).
  patch(id: number, set: InboxPatch, now: number): InboxRow
  setStep(id: number, step: string | null, now: number): void
  // apply with a wait event: closes the open wait and opens one with this reason.
  wait(id: number, reason: WaitReason, detail: string | null, now: number): void
  // Closes the open wait, if any. The row's state does not change.
  endWait(id: number, by: WaitEnd, now: number): void
  waits(id: number): WaitRecord[]
  // Waiting rows, not asked yet and without the owner's send now, received at least olderThanMs before now.
  due(now: number, olderThanMs: number): InboxRow[]
  // The outbox. enqueue writes the row and its parts in one transaction; `joined` means an open or recently sent row of
  // the same session, idem key and turn was found, and nothing new was written.
  // `carryFrom`: a failed row of the same message (same idem key) whose progress the new row takes over in the same
  // write: a part that was sent there is sent here, with its message id; a part that may have arrived keeps that mark
  // and its visible id. Parts are matched by place and content.
  enqueue(msg: NewOutbox, now: number, opts?: { carryFrom?: number }): { id: number; joined: boolean }
  // From 'pending' or 'unknown'. A part with mayRepeat goes out with the repeat label.
  partStart(outboxId: number, seq: number, now: number): void
  partDone(outboxId: number, seq: number, messageId: MessageId, now: number): void
  // unknown: the send started and no result is known. Otherwise the part is pending again and the error is kept.
  partFail(outboxId: number, seq: number, error: string, unknown: boolean, now: number): void
  // Only for an optional part.
  partSkip(outboxId: number, seq: number, now: number): void
  outboxRetry(id: number, nextTryAt: number, error: string, now: number): void
  outboxSettle(id: number, state: 'sent' | 'failed' | 'dropped', now: number): void
  // Open rows that are due (no next try, or next try reached), oldest first, with their parts.
  outboxOpen(now: number): OutboxRow[]
  outboxGet(id: number): OutboxRow | null
  // The rows of one turn of a session, oldest first. The session is named by its key alone (SessionRef.key): its other
  // fields can change inside a turn (the backend session id arrives with a hook).
  outboxOfTurn(sessionKey: string, turn: number): OutboxRow[]
  // The highest turn number a row of that session has, 0 when it has none.
  outboxLastTurn(sessionKey: string): number
  // The body the store kept for the text part that went out as this chat message (without the visible id and the notes
  // the way out added), or null when no part has this message id.
  outboxBodyOf(messageId: MessageId): string | null
  // The turn number a session had reached, as the last router wrote it (0: nothing written), and the write of it.
  outboxTurn(sessionKey: string): number
  setOutboxTurn(sessionKey: string, turn: number, now: number): void
  // Whether a button of kind 'outbox' was ever made for this row: the owner was asked about it.
  outboxAsked(id: number): boolean
  // The ids of the failed answers a 'durable' writer left since `since` that the owner was never asked about.
  outboxUnasked(since: number): number[]
  // Ends, as dropped, the open rows a 'shadow' writer left: the old path sent them or reported them, and no start may
  // send them again. Returns the number of rows ended.
  endShadowRows(now: number): number
  // Parts in 'sending' become 'unknown' and their rows 'pending'. Returns the number of parts changed.
  markUnknownAfterCrash(now: number): number
  button(b: NewButton, now: number): number
  buttonBy(kind: string, ref: string): ButtonRow | null
  // The buttons of one kind whose ref starts with `prefix`, in every state, oldest first.
  buttonsByRefPrefix(kind: string, prefix: string): ButtonRow[]
  // The live buttons of one kind, oldest first.
  liveButtons(kind: string): ButtonRow[]
  // Wins only for a live button that has not expired. `effect` runs in the same transaction; a throw undoes the claim.
  claim(id: number, action: string, pressKey: string, now: number, effect?: (tx: MessagesStore) => void): boolean
  finishButton(id: number, result: string, now: number): void
  updateButton(id: number, payload: unknown, now: number): void
  // A claimed button becomes live again with this payload: its entry goes on to a next tap, or a tap that the end of the
  // router cut off is offered again. False when the button is not claimed.
  reviveButton(id: number, payload: unknown, now: number): boolean
  // The chat message that carries the keyboard of a button made before that message was sent.
  placeButton(id: number, messageId: MessageId, dm: boolean, now: number): void
  // Buttons whose tap was taken but never finished: after a start, taps that the end of the router cut off.
  claimedButtons(): ButtonRow[]
  // Ends a live or claimed button whose subject is gone. A button that ended already stays as it is.
  voidButton(id: number, now: number): void
  // Ends the live buttons past their expiry. Returns the buttons that ended.
  expireButtons(now: number): ButtonRow[]
  heartbeat(now: number): void
  lastAlive(): number
  markStop(clean: boolean, now: number): void
  // Deletes the settled rows older than keepMs (all three tables), then checkpoints the WAL.
  prune(now: number, keepMs: number): { inbox: number; outbox: number; buttons: number }
  close(): void
}
