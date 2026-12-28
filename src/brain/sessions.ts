// Session registry and per-session state: the Session type, names, history, and the live registry. No I/O.
//
// Identity: a session with a process is keyed `<pid>:<start>`, where start is the process start time (procKey). A pid
// alone is reused by the OS, so a dead session's key must never match a new process. A session without a pid is keyed
// `cwd:<folder>`. A key is fixed once assigned: a pid-less session that later gets a pid keeps its key, and is found by
// pid and start (Registry.claim), so topics and the message map never need rekeying.
import { basename } from 'node:path'
import { createHash } from 'node:crypto'
import { OutboundLedger } from '../router/outbound.ts'
import { MINUTE, cutAt, redact } from './common.ts'
import type { MessageId, ReactKind, ThreadId } from './chat-types.ts'
import type { AgentKind } from '../ports.ts'

export const NULL_PID_TTL_MS = 2 * 60 * MINUTE
export const HISTORY_LEN = 6
export const HISTORY_CHARS = 300

export type SessionKey = number | string

// A process as the router sees it: its pid and its start time ('' when it could not be read).
export type ProcRef = { pid: number; start: string }

export function procKey(p: ProcRef): string {
  return `${p.pid}:${p.start}`
}

// The ProcRef of a pid, or null without one. `readStart` gives the start time, or null when unreadable.
export function procRef(pid: number | null, readStart: (pid: number) => string | null): ProcRef | null {
  return pid === null ? null : { pid, start: readStart(pid) ?? '' }
}

// One message exchanged with the user, as the router saw it: inbound content delivered to the session
// ('user') or text the session sent ('agent'). Stored already redacted and truncated.
export type HistoryEntry = { dir: 'user' | 'agent'; text: string }

export type Session = {
  key: SessionKey
  name: string
  project: string
  cwd: string
  // The kind of agent this session runs. A new session is 'claude' (newSession).
  agent: AgentKind
  // The profile the router started the session with (see profiles.ts). 'claude' for a session it did not start.
  profile: string
  // The profile and read-only choice the router started the session with. Unset for a session it did not start, or one
  // restored from disk without it. (`start` is the process start time, so this is named apart.)
  startedWith?: { profile: string; readOnly: boolean }
  // The spawn token of the backend slot this session holds (router/backends.ts), set when its router start registers.
  backendKey?: string
  pid: number | null
  // The process start time that goes with pid ('' when unknown or no pid).
  start: string
  hasChannel: boolean
  connected: boolean
  spawned: boolean
  lastActive: number
  // What last set lastActive: a short label ('new', 'register', 'hook:<event>', 'prompt', 'stop', 'notify', ...).
  lastActiveBy: string
  turnStart: number
  inTurn: boolean
  // The messages whose reaction is still moving (the last kind set on each), newest last; see router/reactions.ts.
  reacted: Array<{ id: MessageId; kind: ReactKind }>
  // What was sent in the current turn; see outbound.ts.
  outbound: OutboundLedger
  lastSentAt: number
  lastProactiveAt: number
  waiting: boolean
  // Last HISTORY_LEN messages, oldest first.
  history: HistoryEntry[]
  // The backend's session id (Claude Code: its session_id, the transcript name), from the hook payloads. Lets /resume
  // tell that a transcript is already open in a channel session.
  backendSessionId: string | null
  // Counts the context resets of this session (a SessionStart hook with source compact or clear). Starts at 0. Together
  // with backendSessionId it names the context a message was sent in (contextStamp, brain/msgmap.ts).
  epoch: number
  // The newest Telegram message delivered to this session whose turn has not ended yet. The session's answers quote it
  // (once), and a session that dies while it is set is reported as terminated. Cleared when the turn ends.
  pendingTg: { messageId: MessageId; thread: ThreadId | null; replied: boolean } | null
  // The session has a phone turn: a message from the phone was delivered to it, and the owner has not typed at the desk
  // since (a desk prompt ends it, see the UserPromptSubmit hook). A question or permission prompt of the session goes to
  // Telegram while this is set, even when the owner is at the desk (hasPhoneTurn, router/shared.ts). Unlike pendingTg,
  // it survives a Stop only for a message that was queued while the turn ran (phoneQueued).
  phoneTurn: boolean
  // A phone message was delivered while the session's turn was busy: the Stop of that turn does not end the phone turn.
  phoneQueued: boolean
  // The turn is one a scheduled task started (its first message came from an addon, origin 'addon'). A task turn that ends
  // with only [SILENT] has nothing to report, so nothing is forwarded (see onTurnEnded). Any other delivered message clears it.
  taskTurn: boolean
}

// ---------- names ----------

// `project` if free, else `project#N` with the lowest free N >= 2.
export function assignName(project: string, taken: ReadonlySet<string>): string {
  if (!taken.has(project)) return project
  for (let n = 2; ; n++) {
    const candidate = `${project}#${n}`
    if (!taken.has(candidate)) return candidate
  }
}

function mostRecent(list: Session[], pred: (s: Session) => boolean): Session | undefined {
  let best: Session | undefined
  for (const s of list) {
    if (!pred(s)) continue
    if (!best || s.lastActive > best.lastActive) best = s
  }
  return best
}

// ---------- registry ----------

// A session registered by its backend (registerExternal). Its key is `oc:<id>`, so a hook never adopts it.
function isExternal(s: Session): boolean {
  return String(s.key).startsWith('oc:')
}

export function newSession(key: SessionKey, name: string, cwd: string, pid: number | null, now: number, start = ''): Session {
  return {
    key,
    name,
    project: basename(cwd) || cwd,
    cwd,
    agent: 'claude',
    profile: 'claude',
    pid,
    start: pid === null ? '' : start,
    hasChannel: false,
    connected: false,
    spawned: false,
    lastActive: now,
    lastActiveBy: 'new',
    turnStart: now,
    inTurn: false,
    reacted: [],
    outbound: new OutboundLedger(),
    lastSentAt: 0,
    lastProactiveAt: 0,
    waiting: false,
    history: [],
    backendSessionId: null,
    epoch: 0,
    pendingTg: null,
    phoneTurn: false,
    phoneQueued: false,
    taskTurn: false,
  }
}

// The session_id a hook payload carries. Anything else (missing, oversized, odd characters) is ignored.
export const SESSION_ID_RE = /^[A-Za-z0-9-]{1,200}$/
export function validSessionId(v: unknown): string | null {
  return typeof v === 'string' && SESSION_ID_RE.test(v) ? v : null
}

// The short id of a chat: 3 characters from the sha256 of its backend session id. Nothing is stored, so it is the same
// after a restart; a new backend session (a new chat, /clear) gets a new one.
export const CHAT_ID_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
export function chatId(backendSessionId: string): string {
  const digest = createHash('sha256').update(backendSessionId).digest()
  return Array.from(digest.subarray(0, 3), (b) => CHAT_ID_ALPHABET[b % CHAT_ID_ALPHABET.length]).join('')
}

// What the owner reads for a session: its name, and `name-id` once it has a backend session id.
export function labelOf(s: Pick<Session, 'name' | 'backendSessionId'>): string {
  return s.backendSessionId ? `${s.name}-${chatId(s.backendSessionId)}` : s.name
}

// Records one exchanged message. Redacts first, then truncates, so a secret cut at the limit cannot leak.
export function pushHistory(s: Session, dir: HistoryEntry['dir'], text: string, secrets: readonly string[]): void {
  const clean = redact(text, secrets).trim()
  if (!clean) return
  const short = clean.length > HISTORY_CHARS ? cutAt(clean, HISTORY_CHARS - 1) + '…' : clean
  s.history.push({ dir, text: short })
  if (s.history.length > HISTORY_LEN) s.history.splice(0, s.history.length - HISTORY_LEN)
}

// A session that is not in any registry: used to deliver a request (tg-notify) without listing the process.
export function detachedSession(proc: ProcRef | null, cwd: string, now: number): Session {
  const key = proc ? procKey(proc) : `cwd:${cwd}`
  return newSession(key, basename(cwd) || cwd, cwd, proc?.pid ?? null, now, proc?.start ?? '')
}

// Live session registry. Mutates only its own Session objects; no I/O.
export class Registry {
  private readonly byKey = new Map<SessionKey, Session>()
  // Called with each session as it is claimed: created, or adopted once its pid is known. The router uses it to attach
  // the session's outbound ledger (see core.ts).
  private readonly onClaim: ((s: Session) => void) | undefined

  constructor(onClaim?: (s: Session) => void) {
    this.onClaim = onClaim
  }

  list(): Session[] {
    return [...this.byKey.values()]
  }

  get(key: SessionKey): Session | undefined {
    return this.byKey.get(key)
  }

  // Forgets a session. Returns it, or undefined if it was not registered.
  remove(key: SessionKey): Session | undefined {
    const s = this.byKey.get(key)
    this.byKey.delete(key)
    return s
  }

  // A channel registration. Without a pid, the channel is its own session (one per connection). `agent` is the kind of
  // the registering session: only a pid-less session of that kind is adopted, and a new session gets that kind.
  registerChannel(proc: ProcRef | null, cwd: string, now: number, agent: AgentKind = 'claude'): Session {
    const s = this.claim(proc, cwd, now, true, agent, 'register')
    s.hasChannel = true
    s.connected = true
    return s
  }

  // A session a backend registers by its own id (`key`), with no process and no socket. Returns the session with that
  // key if present, else creates it. It is connected while the backend keeps attaching it (see sweep).
  registerExternal(key: string, cwd: string, now: number, agent: AgentKind): Session {
    let s = this.byKey.get(key)
    if (!s) {
      const name = assignName(basename(cwd) || cwd, new Set(this.list().map((x) => x.name)))
      s = newSession(key, name, cwd, null, now)
      s.agent = agent
      s.hasChannel = true
      this.byKey.set(key, s)
    }
    s.connected = true
    s.lastActive = now
    s.lastActiveBy = 'attach'
    this.onClaim?.(s)
    return s
  }

  upsertFromHook(proc: ProcRef | null, cwd: string, now: number, by = 'hook'): Session {
    return this.claim(proc, cwd, now, false, 'claude', by)
  }

  // Drops sessions whose process is gone: `alive(pid, start)` must say the process with that start time still exists.
  // A pid-less session lives while connected or recently active.
  sweep(now: number, alive: (pid: number, start: string) => boolean): Session[] {
    const removed: Session[] = []
    for (const s of this.byKey.values()) {
      const live = s.pid !== null ? alive(s.pid, s.start) : s.connected || now - s.lastActive < NULL_PID_TTL_MS
      if (!live) removed.push(s)
    }
    for (const s of removed) this.byKey.delete(s.key)
    return removed
  }

  // The registered session a pid-less hook in `cwd` belongs to, found without changing anything (claim adopts it). A hook
  // without a pid can only be attributed to a session without a pid in its folder. A pid-less notify from a non-Claude
  // agent (an opencode session's own tg-notify) has no claude pid: if exactly one live non-Claude session is in this
  // folder (e.g. a desk session), it is that session, not a new one.
  attributable(cwd: string, agent: AgentKind = 'claude'): Session | undefined {
    const s = mostRecent(this.list(), (x) => x.pid === null && x.cwd === cwd && x.agent === agent && !isExternal(x))
    if (s !== undefined || agent !== 'claude') return s
    const others = this.list().filter((x) => x.agent !== 'claude' && x.cwd === cwd && (x.connected || x.pid !== null))
    return others.length === 1 ? others[0] : undefined
  }

  private claim(proc: ProcRef | null, cwd: string, now: number, channel: boolean, agent: AgentKind = 'claude', by = 'claim'): Session {
    let s: Session | undefined
    if (proc) {
      s = this.list().find((x) => x.pid === proc.pid && x.start === proc.start)
      if (!s) {
        // A hook session first seen without a pid is adopted once its pid is known. A connected channel is never adopted.
        // Only a session of the same kind is adopted (a claude hook never takes an opencode session, and the reverse).
        s = mostRecent(this.list(), (x) => x.pid === null && !x.connected && x.cwd === cwd && x.agent === agent && !isExternal(x))
        if (s) {
          s.pid = proc.pid
          s.start = proc.start
        }
      }
    } else if (!channel) {
      s = this.attributable(cwd, agent)
    }
    if (!s) {
      const project = basename(cwd) || cwd
      const name = assignName(project, new Set(this.list().map((x) => x.name)))
      const key = proc ? procKey(proc) : this.pidlessKey(cwd)
      s = newSession(key, name, cwd, proc?.pid ?? null, now, proc?.start ?? '')
      s.agent = agent
      this.byKey.set(key, s)
    }
    s.lastActive = now
    s.lastActiveBy = by
    this.onClaim?.(s)
    return s
  }

  private pidlessKey(cwd: string): string {
    let key = `cwd:${cwd}`
    for (let n = 2; this.byKey.has(key); n++) key = `cwd:${cwd}#${n}`
    return key
  }
}

export function mostRecentInProject(live: Session[], project: string): Session | undefined {
  return mostRecent(live, (s) => s.project === project)
}
