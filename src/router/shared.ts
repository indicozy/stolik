// Shared router types, constants and small helpers (moved out of core.ts; behaviour unchanged).
import type { Rows } from './state.ts'
import { randomBytes } from 'node:crypto'
import type { Inbound, SendTarget } from '../brain/chat-types.ts'
import type { ResumeItem } from '../brain/resume.ts'
import type { OcSessionInfo } from '../adapters/agent/opencode-service-client.ts'
import type { AgentKind, SocketConn, StartSpec } from '../ports.ts'
import type { CallKey } from '../brain/posttool.ts'
import type { AskInput } from './ask.ts'
import type { PermissionDetails, Session } from './state.ts'
import type { Router } from './core.ts'
import { MINUTE } from '../brain/common.ts'
import type { MessageId } from '../brain/chat-types.ts'

export const SPAWN_TIMEOUT_MS = 90_000
export const SWEEP_MS = 30_000
export const MAX_INBOUND_BYTES = 20 * 1024 * 1024
export const PENDING_CAP = 200
export const TYPING_REFRESH_MS = 4_000
export const LOCK_TEXT = '🔒 locked — unlock at the desk with `stolik-ctl unlock`'
export const ASK_BACK_TEXT = '🖥 back at the desk — answer in the terminal'
export const ASK_CANCELLED_TEXT = '✖ cancelled'
// A phone-raised ask released after PHONE_ASK_HOLD_MS with no answer.
export const PHONE_ASK_TIMEOUT_TEXT = '⏱ no answer for 10 min, moved to the PC'
// A phone-raised ask (see PendingAsk.phoneRaised) stays at the desk this long from its creation, then is released.
export const PHONE_ASK_HOLD_MS = 10 * MINUTE
// The idle close warning comes this long before the close (idle close: the session is closed at idleCloseMinutes).
export const IDLE_WARN_MS = 5 * MINUTE

// The idle warning posted in a session's topic, kept until it is closed or the session shows activity. messageId null while
// the send is still in flight.
// uncertain: the send failed in a way that may still have delivered it (transient). Kept, not resent; it arms the close.
export type IdleWarning = { messageId: MessageId | null; at: number; text: string; uncertain?: boolean }

export type PendingPerm = {
  session: Session
  // null while the prompt's send is still in flight (the entry is in router.pending before the send).
  messageId: MessageId | null
  text: string
  details: PermissionDetails
  // Fixed when the request arrives: a redacted request can never be allowed from Telegram.
  redacted: boolean
  // Whether the full text has been on screen (first view or See more). Allow needs it.
  shown: boolean
  // Whether See more was tapped.
  expanded: boolean
  createdAt: number
  // One reminder reply is sent at half the TTL (approvalReminderDue).
  reminded: boolean
}

// A delivery ready to send: the body the session gets, and the meta keys. Media is downloaded (and
// transcribed) before the route is known, so a routed message is not fetched twice.
export type Prepared = { body: string; meta: Record<string, string> }

// A PermissionRequest hook waiting for the user's answer in Telegram. `conn` is the hook's connection; the
// decision goes back on it. `messageIds` are the Telegram messages that belong to the ask (swipe-replies to any
// of them answer it); `text` is the last message's text, without its buttons.
export type PendingAsk = {
  id: string
  // The mod's id for a raced dialog (see AskMsg.raceId): ask_resolved finds the ask by it.
  raceId?: string
  input: AskInput
  toolInput: unknown
  session: Session
  conn: SocketConn
  createdAt: number
  messageIds: MessageId[]
  text: string
  // AskUserQuestion only: the question being asked, the picks so far (multi-select), the answers so far.
  qIdx: number
  selected: Set<number>
  answers: Record<string, string>
  reminded: boolean
  // Raised by a session that has a phone turn (hasPhoneTurn): forwarded at the desk too, and kept there PHONE_ASK_HOLD_MS.
  phoneRaised: boolean
  // A permission request that is not whole in the chat: the reason a hook-path Allow is refused (Deny is still offered).
  refusal?: string
}

// A session has a phone turn (Session.phoneTurn): a message from the phone started it, and no desk prompt has ended it.
export function hasPhoneTurn(s: { phoneTurn: boolean } | undefined): boolean {
  return s !== undefined && s.phoneTurn
}

// A permission message whose prompt ended without a verdict from the terminal the router saw: a released or dropped Permission
// ask, or a channel prompt the sweep expired. A PermResolved within RECENT_PERM_TTL_MS edits it with the verdict. Either
// `key` (a hook ask's exact input) or `preview` (a channel prompt's input preview) matches the call.
export type RecentPerm = {
  pid: number | null
  tool_name: string
  key: CallKey | null
  preview: string | null
  messageId: MessageId
  text: string
  at: number
}

// The /resume buttons of one list: the items, by button index. Expires after RESUME_PENDING_TTL_MS.
// `to` is where the picker was sent (a folder topic, or General when unset): the resume's messages go there too.
export type PendingResume = { items: ResumeItem[]; createdAt: number; to?: SendTarget }

// The /oc buttons of one list: the desk sessions, by button index. Same expiry and `to` as PendingResume.
export type PendingOc = { items: OcSessionInfo[]; createdAt: number; to?: SendTarget }

export type SpawnQueue = {
  project: string
  // When the start was queued (router clock, ms): the start's line says how long it took.
  startedAt: number
  // The kind of agent the queued session runs (see AgentKind in ports.ts).
  agent: AgentKind
  // The folder the session starts in (a realpath): the key of the queue in Router.spawns.
  real: string
  tmuxName: string
  items: Array<{ m: Inbound; content: string; prepared?: Prepared; repeat?: boolean }>
  timer: unknown
  // Set by /resume: the transcript id being resumed (it registers into its folder's topic).
  resumeOf?: string
  // What the session is started with (the profile, read-only, a resumed id): given to the backend's startSession.
  spec: StartSpec
  // The name of the profile the session runs (profiles.ts); set on the session when the queue is flushed.
  profile: string
  // Given to the session in its tmux environment; only the register that echoes it takes this queue (spawn.ts).
  token: string
  // The pane's process, once known: the fallback match for a register that carries no token (spawn.ts).
  panePid: number | null
}

// A plain message or a New request waiting on the user (design §4.4). Modes:
//   delivered  forwarded to the one active session (or a name matched it); its "wrong one?" button is live.
//   moving     "wrong one?" was tapped: the other sessions are offered (candidates).
//   ask        the buttons: sessions (candidates), New, quick, read, web.
//   folder     New (or Other…) was tapped: the folder picker (folders).
//   launch     a folder is chosen (folder): [Read-only] [Full].
//   confirm    a name or the model preselected a target: pick (a session, [Yes] [Other…]) or folder ([Full] [Read-only]
//              [Other…]); candidates are the live sessions for Other….
//   started    a folder's session was started by the router (tmuxName); "wrong one?" offers Stop it and the picker.
export type RoutePending = {
  m: Inbound
  prepared: Prepared
  mode: 'ask' | 'delivered' | 'moving' | 'folder' | 'launch' | 'started' | 'confirm'
  messageId: MessageId
  text: string
  // ask / moving / confirm: session buttons index into this list (confirm: the live sessions for Other…). Other modes: unused.
  candidates: Session[]
  // Config `buttons` "durable": the inbox row of the message (null: it has none), and whether this entry was read back
  // from its row after a restart (handlers/route.ts).
  rowId?: number | null
  fromRow?: boolean
  // Config `buttons` "durable": the copy of the message in the entry's row is not the message (the store redacts what it
  // writes). An entry of an earlier run then never sends that copy on.
  altered?: boolean
  // ask: rows that stand under the session buttons (the Drop of a message sent on late), kept for a redraw.
  more?: Rows
  // delivered / moving: the session the message went to first.
  from?: Session
  // confirm: the session a name or the model preselected (a session confirm).
  pick?: Session
  // confirm: how the target was chosen (audit only: the source is "match" or "model").
  via?: { source: 'match' | 'model'; reason: string; confidence?: number }
  // folder: the folders the picker offers, by button index.
  folders: string[]
  // folder: the page of the picker on the message (0-based).
  page?: number
  // launch / confirm / started: the folder the session starts in.
  folder: string | null
  // started: the tmux session the router started (for Stop it).
  tmuxName?: string
  createdAt: number
}

export type Answer = (t?: string) => Promise<void>

export function newRouteId(): string {
  return randomBytes(4).toString('hex')
}

export function lastMessageId(a: PendingAsk): MessageId | undefined {
  return a.messageIds[a.messageIds.length - 1]
}

export function notConnected(s: Session): string {
  return `Not delivered: ${s.name} is not connected right now. Send it again in a moment.`
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export function metaSafe(v: string): string {
  return v.replace(/[^A-Za-z0-9 _.@-]/g, '_').slice(0, 64)
}

// Drops the topic entries (Router.topicNext) that `drop` picks. An entry goes when its instance is gone or replaced.
export function dropTopicNext(router: Router, drop: (next: { real: string; q: SpawnQueue }) => boolean): void {
  for (const [threadId, next] of router.topicNext) if (drop(next)) router.topicNext.delete(threadId)
}
