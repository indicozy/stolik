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

export type InboxView = Pick<InboxRow, 'state' | 'reason' | 'step' | 'receivedAt' | 'lateOk' | 'askedAt' | 'kind'>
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
}

export type OutboxRow = Omit<NewOutbox, 'parts' | 'buttons'> & {
  id: number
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
