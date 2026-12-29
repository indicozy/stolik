// Router (brain): the coordinator. It holds the state the handlers share and wires Telegram and socket events to the
// handler modules: src/router/handlers/* (events), send.ts, deliver.ts and spawn.ts (flows), shared.ts (types and
// constants). The decisions live in those modules. The adapters are built by src/app.ts and arrive through
// RouterDeps; this file imports no adapter module at run time.
import type { PairingControl } from './pairing-control.ts'
import { defaultStateDir, inboxDirOf, type OutboundFiles } from '../config.ts'
import type { AddonsPort, AgentBackend, AgentKind, Audit, ChatLogPort, Clock, Logger, MlPort, PlatformPort, SocketConn, SocketHandler, StorePort } from '../ports.ts'
import type { ChatId, ChatPort, MessageId, ThreadId, UserId } from '../brain/chat-types.ts'
import { BOT_COMMANDS } from '../brain/commands.ts'
import type { ChatTrace } from '../brain/chatlog.ts'
import type { UsagePort } from './addon-bridge.ts'
import { newTraceId, runTraced, traceFromPayload, warnOrLog, type Check } from '../brain/observe.ts'
import type { TraceSink } from './traced-chat.ts'
import type { LogsTopic } from './logs-topic.ts'
import type { ForensicsRequest } from './forensics.ts'
import type { DebugExtras } from './handlers/debug.ts'
import { resolveProfiles, type ResolvedProfiles } from '../brain/profiles.ts'
import { IN_TURN_IDLE_MS, MsgMap, Registry, RateLimiter, loadMsgMap, type MsgEntry, type Session } from './state.ts'
import { RoutePendingStore, type RouterAutoStart } from '../brain/route.ts'
import {
  SWEEP_MS, type PendingAsk, type PendingOc, type PendingPerm, type PendingResume, type RecentPerm, type RoutePending, type SpawnQueue,
} from './shared.ts'
import { onSocket, onSocketClose } from './handlers/socket.ts'
import { onCallback } from './handlers/callbacks.ts'
import { onInbound } from './handlers/inbound.ts'
import { logSocketDrop } from './outcome.ts'
import type { Intake } from './intake.ts'
import { resumeAtStart, startOutbox, stopOutbox, type OutboxMode } from './outbox.ts'
import { handleOrReplay, replayAtStart } from './replay.ts'
import { cutOffTaps, tellInterruptedTaps } from './buttons.ts'
import { settleOrphans } from './perm-rows.ts'
import { onChatEvent } from './handlers/group.ts'
import { announceBoot, stripStaleKeyboards, sweep } from './handlers/timers.ts'
import { onAccessLost } from './handlers/group.ts'
import { offerBuiltins } from './handlers/builtins.ts'
import { TOPIC_TIDY_DELAY_MS, reopenClosedTopics, sendTarget, tidyTopicNames } from './topics.ts'
import { attachLedger, saveNow, say } from './send.ts'
import { startLedgerPrune } from './outbound.ts'
import { errMsg } from './log.ts'
import { clearStaleMarkers, closeOpenApprovals } from './restart.ts'
import { parseTopics, type TopicRec } from '../brain/topics.ts'
import { parseMutes, type Mutes } from '../brain/mute.ts'
import { isThreadMuted, withTopicMute } from './mute.ts'
import type { SessionKey } from '../brain/sessions.ts'
import type { OcSessionInfo } from '../adapters/agent/opencode-service-client.ts'
import type { DeskInfo } from './handlers/agent-events.ts'
import type { IdleVerdict } from '../brain/idle.ts'
import type { E2e } from './e2e.ts'
import { Holds } from './gate.ts'
import { ButtonTokens } from '../addons-host/tokens.ts'
import type { MessagesStore } from '../brain/messages-types.ts'
import type { IdleWarning } from './shared.ts'
import type { Backends } from './backends.ts'
import type { KeepwarmOutcome } from '../adapters/keepwarm.ts'

// Everything the router reaches outside itself. src/app.ts builds the real adapters and passes them in.
// What the router needs from the opencode desk. The lookups return null when the service endpoint cannot be resolved.
export type DeskPort = {
  list(limit: number): Promise<OcSessionInfo[] | null>
  lastText(id: string): Promise<string | null>
  // Registers the session on the desk and gives it its folder topic. A session the user detached is attached again.
  attach(info: DeskInfo): Promise<void>
  // Stops the desk watching the session (its opencode session is kept). Also keeps it from auto-attaching again.
  detach(key: SessionKey): void
  // Stops the desk watching the session (its opencode session is kept), like detach, but the session may auto-attach again on
  // its next turn. The idle sweep uses it: an idle desk session leaves the registry and comes back when it is used.
  release(key: SessionKey): void
}

export type RouterDeps = {
  // The owner's Telegram user id (the chat id of the private chat with the bot).
  ownerId: UserId
  // The chat.ownerAlias of the config: the `user` the session sees for the owner. Null: the sender's platform name.
  ownerAlias?: string | null
  // The chat app the router runs on (chat.app): the `chat_app` the session sees. Telegram today.
  chatApp?: string
  // The start-up group id from the config (plan 2.1). The stored id (set by /bind) wins. Null: DM mode.
  groupId?: ChatId | null
  // Strings redacted from everything sent to Telegram (the bot token and any old token).
  secrets: string[]
  // The owner's home folder: attachment and path checks.
  home: string
  // The router's state folder and the received-attachments folder: outbound file rules refuse the state folder. Default:
  // the folders for `home` (config.ts defaultStateDir and inboxDirOf).
  stateDir?: string
  inboxDir?: string
  // Named in the start-up log line only.
  socketPath: string
  chat: ChatPort
  store: StorePort
  platform: PlatformPort
  // The Claude Code backend. Also the one used for calls that are not keyed by a session (trust, pids, transcripts).
  agent: AgentBackend
  // The other agent backends by kind (the opencode backend). Each session-keyed call goes to the backend of the session's
  // kind (Router.agentFor). Absent: only the Claude backend runs.
  agents?: Partial<Record<AgentKind, AgentBackend>>
  // Run at the end of start() (the opencode desk restores its attached sessions here). A failure is logged, not thrown.
  afterStart?: () => Promise<void>
  // The opencode desk's port for /oc and /close (app.ts builds it; the router never sees the service password).
  desk?: DeskPort
  ml: Pick<MlPort, 'transcribe' | 'close'>
  clock: Clock
  audit: Audit
  logger: Logger
  // Optional: without it nothing is logged and downloads land in the Telegram inbox (tests run this way).
  chatLog?: ChatLogPort
  // Addons (plan 2.9). Optional: without it the router behaves as before.
  addons?: AddonsPort
  // `/usage` text (plan 2.8). Optional: without it /usage says it is not set up.
  usage?: UsagePort
  // The E2E driver (docs/e2e.md). Set only when the router runs with STOLIK_E2E=1; the socket refuses e2e messages otherwise.
  e2e?: E2e
  // Observability (design §Observability). All optional: without them the router behaves as before.
  // The trace map (Telegram message id to trace id; kept 7 days).
  traces?: TraceSink
  // The Logs topic: warnings and errors are posted there (the log sink is installed by app.ts).
  logsTopic?: LogsTopic
  // Writes the forensics file of a failed start; returns its path (null when it could not be written).
  forensics?: (req: ForensicsRequest) => Promise<string | null>
  // What /debug needs from the composition root (queues, ML worker, quota, version).
  debugExtras?: () => Promise<DebugExtras>
  // The doctor checks that do not touch the network, run at start-up (failures go to the Logs topic).
  startupChecks?: () => Promise<Check[]>
  // What a plain message may do by itself (config routerAutoStart). Default "confirm".
  routerAutoStart?: RouterAutoStart
  // Which files a reply may send (config outboundFiles). Default "denylist".
  outboundFiles?: OutboundFiles
  // With no live session, a plain message that is not a reply may start one (config startWhenNoSession). Default true.
  startWhenNoSession?: boolean
  // Seconds a raced plugin dialog waits before it goes to Telegram, per desk or away mode (config askDelay). Default 60 / 0.
  askDelay?: { desk: number; away: number }
  // The config `claudeModel`: the model new bot-started sessions get when `/model` set none. Null: Claude Code's default.
  claudeModel?: string | null
  // The config `defaultAgent`: the harness the bot's own starts (auto-start, name-hit start) run. Default claude.
  defaultAgent?: AgentKind
  // The quota gate before an auto-start: null when the quota allows it, else the reason. Absent: refused (fail closed).
  // The router passes { retry: true } (quotaBlock); see AddonBridge.quotaRefusal.
  quotaRefusal?: (opts?: { retry?: boolean }) => Promise<string | null>
  // Stops a tmux session by its name (Stop it on an auto-started session). Absent: nothing is stopped.
  stopSession?: (name: string) => Promise<boolean>
  // Sends a `/keepwarm` command to a session's terminal and returns the answer (see adapters/keepwarm.ts). Absent: failed.
  sendKeepwarm?: (tmux: string, cwd: string, sessionId: string | null, command: string) => Promise<KeepwarmOutcome>
  // The tmux session whose pane runs a pid, or null (see adapters/tmux.ts tmuxSessionOfPid). Absent: no lookup, so a restarted
  // session gets no tmux name back.
  tmuxOfPid?: (pid: number) => Promise<string | null>
  // Minutes a session may sit idle before it is closed (config idleCloseMinutes). 0: never. Default 60.
  idleCloseMinutes?: number
  // The [📊 Status] button under each answer of a session (config statusButton). Default on.
  statusButton?: boolean
  // The message store's intake (config inbox). Undefined: messages are not stored.
  intake?: Intake
  // How answers go out (config outbox). Default 'memory'. Without a message store it counts as 'memory'.
  outbox?: OutboxMode
  // Where the entries behind multi-tap buttons are kept (pending-store.ts). Absent: 'memory'.
  buttons?: 'memory' | 'durable'
  // How many router-started sessions may run at once (config maxSpawnedSessions). Default 12.
  maxSpawnedSessions?: number
  // The resolved profiles (config, see brain/profiles.ts). Absent: the built-in claude and opencode profiles from claudeModel.
  profiles?: ResolvedProfiles
  // The backend registry (router/backends.ts). Absent: a profile with a backend is refused as not available here.
  backends?: Backends
  // What `status` reports (see docs/install.md, `stolik update`): the build id read from the router's own folder (null
  // when run from source), the schema number of the database, and the outbound messages queued or in flight. Absent: null, 0.
  build?: string | null
  schema?: number | null
  outboundPending?: () => number
}

// Whether a restart now would cut nothing off, in every mode: no message from the chat is half handled (an inbox row in
// `received`, `prepared` or `routed`), no part of an answer is on its way, no session is being started, and no session
// is in the middle of a turn the owner started from the phone. `why` names the first thing that is open.
// `askerPid`: the claude pid of the session that asks (it runs `stolik update` because the owner told it to from the
// phone). Its own turn is left out, or it would wait for itself; everything else of it counts as for any session.
export function isQuiet(router: Router, opts: { askerPid?: number | null } = {}): { quiet: boolean; why: string } {
  const busy = (why: string): { quiet: boolean; why: string } => ({ quiet: false, why })
  const count = (n: number, one: string, many: string): string => (n === 1 ? one : `${n} ${many}`)
  const store = router.intake?.messages
  if (store) {
    try {
      const inbound = store.open().filter((r) => r.state === 'received' || r.state === 'prepared' || r.state === 'routed').length
      if (inbound > 0) return busy(count(inbound, 'a message from the chat is being handled', 'messages from the chat are being handled'))
      const sending = store.outboxOpen(Number.MAX_SAFE_INTEGER).filter((r) => r.parts.some((p) => p.state === 'sending')).length
      if (sending > 0) return busy(count(sending, 'an answer is being sent', 'answers are being sent'))
    } catch (e) {
      // A store that cannot be read is not called quiet.
      return busy(`the message store could not be read: ${errMsg(e)}`)
    }
  }
  if (router.spawns.size > 0) return busy(count(router.spawns.size, 'a session is starting', 'sessions are starting'))
  const now = router.clock.now()
  const asker = opts.askerPid ?? null
  const turn = router.registry.list().find((s) => s.inTurn && now - s.lastActive < IN_TURN_IDLE_MS && s.pendingTg !== null && (asker === null || s.pid !== asker))
  if (turn) return busy(`${turn.name} is working on a message from the phone`)
  return { quiet: true, why: '' }
}

export class Router {
  // Shared state. Public because the handler modules read and update it; nothing else should.
  // Each claimed session gets its outbound ledger attached (idempotent), so rows persisted before a restart are read
  // back before the first Stop-forward or requested-dedupe check. Sessions keyed by a cwd (no pid) keep that key, so they
  // are attached on their first send instead (their key is not a pid key; see brain/sessions.ts).
  readonly registry = new Registry((s) => {
    if (!(typeof s.key === 'string' && s.key.startsWith('cwd:'))) attachLedger(this, s)
  })
  msgMap: MsgMap = new MsgMap()
  readonly chat: ChatPort
  readonly store: StorePort
  readonly platform: PlatformPort
  readonly agent: AgentBackend
  // Every backend by kind; the Claude one is `agent`. See agentOf / agentFor.
  private readonly backends: Partial<Record<AgentKind, AgentBackend>>
  private readonly afterStart?: () => Promise<void>
  // The opencode desk for /oc and /close. Absent when the desk is off: then /oc says so and /close detaches nothing.
  readonly desk: DeskPort | null
  readonly ml: Pick<MlPort, 'transcribe' | 'close'>
  readonly clock: Clock
  readonly audit: Audit
  readonly logger: Logger
  readonly chatLog: ChatLogPort | null
  // What is learned about each incoming message while it is handled (see handlers/inbound.ts). Keyed by message id.
  readonly chatTrace = new Map<MessageId, ChatTrace>()
  readonly addons: AddonsPort | undefined
  // The addons' button data behind their `ax:<token>` buttons (addons-host/tokens.ts). In memory: a restart strips them.
  readonly addonButtons: ButtonTokens
  // Messages an addon holds to a session before delivery (the gate point, gate.ts). Keyed by Telegram message id.
  readonly holds = new Holds()
  readonly usage: UsagePort | undefined
  readonly routerAutoStart: RouterAutoStart
  readonly outboundFiles: OutboundFiles
  readonly askDelay: { desk: number; away: number }
  readonly startWhenNoSession: boolean
  // Set when stop() begins: asks still waiting for their delay then send nothing.
  stopping = false
  // The config `claudeModel` (see RouterDeps.claudeModel). The store's `/model` setting takes precedence (spawn.ts).
  readonly configModel: string | null
  // The config `defaultAgent` (see RouterDeps.defaultAgent). Default 'claude'.
  readonly defaultAgent: AgentKind
  // The profiles a start can run (see RouterDeps.profiles). defaultName is the profile a start uses when none is named.
  readonly profiles: ResolvedProfiles
  // The backend registry (see RouterDeps.backends). Undefined: profiles with a backend are refused.
  readonly backendPool: Backends | undefined
  // Asked before an auto-start (see RouterDeps.quotaRefusal). Public so the handlers and tests can call it.
  quotaRefusal: (opts?: { retry?: boolean }) => Promise<string | null> = async () => 'the quota is not known'
  // Stops a tmux session (see RouterDeps.stopSession). Public so tests can replace it.
  stopSession: (name: string) => Promise<boolean> = async () => false
  // Sends a keep-warm command to a session's terminal (see RouterDeps.sendKeepwarm). Public so tests can replace it.
  sendKeepwarm: (tmux: string, cwd: string, sessionId: string | null, command: string) => Promise<KeepwarmOutcome> = async () => ({ kind: 'failed', error: 'keep-warm is not wired' })
  // Finds the tmux session of a claude pid (see RouterDeps.tmuxOfPid). Public so tests can replace it.
  tmuxOfPid: (pid: number) => Promise<string | null> = async () => null
  // The idle close limit in minutes (see RouterDeps.idleCloseMinutes). 0 turns the idle sweep off.
  readonly idleCloseMinutes: number
  // Whether answers get the [📊 Status] button, and the message that carries it per session (see handlers/status-button.ts).
  readonly statusButton: boolean
  readonly intake: Intake | undefined
  // How answers go out: 'memory' (as ever), 'shadow' (also written to the message store) or 'durable' (sent from it).
  readonly outbox: OutboxMode
  // The message store when config `buttons` is "durable" and there is one; else null (the entries stay in memory).
  readonly buttonRows: MessagesStore | null
  readonly statusButtons = new Map<SessionKey, MessageId>()
  // The cap on router-started sessions running at once (see RouterDeps.maxSpawnedSessions).
  readonly maxSpawnedSessions: number
  // Sessions being closed (closeSession). Kept until the session leaves the registry, so a second close or a new idle
  // warning cannot start while the process is still dying.
  readonly closing = new Set<SessionKey>()
  // The idle warning posted per session, waiting for the close or for activity (see close.ts).
  readonly idleWarned = new Map<SessionKey, IdleWarning>()
  // The idle verdict of a session whose transcript was last read, keyed by its transcript mtime (see idleCheck in close.ts).
  readonly transcriptVerdict = new Map<SessionKey, { backendSessionId: string | null; mtime: number; verdict: IdleVerdict }>()
  // When the last auto-start was made (-Infinity: none yet). Shared by every auto-start of this router.
  lastAutoStartAt = -Infinity
  // The E2E driver state, or null (the normal case: the driver is off).
  readonly e2e: E2e | null
  readonly secrets: string[]
  // The owner's Telegram user id.
  // The owner's Telegram user id, or '' before pairing (nobody matches it then). Changed only by a confirmed pairing.
  ownerId: UserId
  // The chat.ownerAlias (see RouterDeps.ownerAlias) and the chat app name the session sees in its channel meta.
  readonly ownerAlias: string | null
  readonly chatApp: string
  // False until the owner pairs (ownerId is ''): then nothing is sent to a chat, and only the pairing code gets in.
  get paired(): boolean {
    return (this.ownerId as string) !== ''
  }
  // The pairing control (router/pairing-control.ts), or null: set by the composition root.
  pairing: PairingControl | null = null
  // The bound supergroup, or null in DM mode (set at start from the store or the config, and by /bind).
  groupId: ChatId | null = null
  readonly configGroupId: ChatId | null
  // Forum topic records of the sessions (plan 2.2). Kept in the store as JSON.
  topics: TopicRec[] = []
  // Folder-topic mutes (spec 24): cwd -> until (null: until /silent off). Kept in the store as JSON (src/brain/mute.ts).
  mutes: Mutes = {}
  // The topic work in progress for each folder (cwd), as a promise that settles when the work does. Work for a folder
  // waits for the one before it (see inFolderLane in topics.ts), so a folder never gets two topics.
  readonly topicsCreating = new Map<string, Promise<void>>()
  readonly home: string
  readonly stateDir: string
  readonly inboxDir: string
  readonly socketPath: string
  readonly limiter = new RateLimiter()
  readonly routePending = new RoutePendingStore<RoutePending>()
  // The socket connection each registered channel session uses, for its socket messages. Delivery is the backend's.
  readonly connSession = new Map<SocketConn, Session>()
  readonly pending = new Map<string, PendingPerm>()
  // What `status` reports (see RouterDeps.build). ready is true once the chat is polling.
  build: string | null
  schema: number | null
  outboundPending: () => number
  ready = false
  readonly spawns = new Map<string, SpawnQueue>()

  // The pids the router registered or started: each registered session's pid and the pane pid of each spawned session
  // (the socket's caller check, see startSocketServer).
  routerPids(): number[] {
    const out: number[] = []
    for (const s of this.registry.list()) if (s.pid !== null) out.push(s.pid)
    for (const q of this.spawns.values()) if (q.panePid !== null) out.push(q.panePid)
    return out
  }
  // Spawn tokens of starts that timed out and were stopped: a register that still echoes one is counted as spawned.
  readonly retiredSpawns = new Map<string, { real: string; at: number }>()
  readonly asks = new Map<string, PendingAsk>()
  // Permission messages whose prompt ended without a seen verdict (see RecentPerm); pruned by age and count.
  readonly recentPerms: RecentPerm[] = []
  // Raced dialogs the terminal answered (raceId -> verdict) while their ask was still in its askDelay wait: onAsk never
  // sends them. Entries are pruned after RACE_RESOLVED_TTL_MS.
  readonly raceResolved = new Map<string, string>()
  readonly resumes = new Map<string, PendingResume>()
  readonly ocLists = new Map<string, PendingOc>()
  // Transcript ids being resumed right now: a second tap must not start a second process on the same transcript.
  readonly resumingIds = new Set<string>()
  locked = false
  lockNotified = false
  saveTimer: unknown = null
  sweepTimer: unknown = null
  tidyTimer: unknown = null
  // Whether the bot can run the bound group. False after it was removed, left, demoted or lost Manage Topics: session
  // output then goes to the DM (see groupMode in topics.ts).
  groupAccess = true
  // The anonymous-admin notice was given (once per run).
  anonymousNoticed = false
  // Edits already answered with "edits are not forwarded" (by message id).
  readonly noticedEdits = new Set<MessageId>()
  // The session each delivered owner message went to (by message id), so an edit of it reaches that session. In memory:
  // lost on a router restart (an edit then gets the notice).
  readonly deliveredTo = new Map<MessageId, MsgEntry>()
  bootStarted = false
  bootTimer: unknown = null
  // The trace map is pruned once an hour (sweep).
  lastTracePrune = 0
  // The desk-flip watcher (timers.ts checkDeskFlip): the last resource mode read, and when it was last read.
  lastDesk: 'desk' | 'away' | null = null
  deskCheckAt = -Infinity
  // The tmux session of each router-started session (for /debug), by session key.
  readonly tmuxBySession = new Map<SessionKey, string>()
  // The queue of the instance a `/new` started in a folder topic (by thread id). The topic's plain messages go to it until
  // that instance writes in the topic (recordMsg), or it is gone. Without it they would go to the session that wrote last
  // there, which is the old one. The queue is set as soon as the start is queued (SpawnOptions.onQueued), so a message
  // during the tmux start already finds it. An entry lapses two hours after its start (`at`, checked in topicNextTarget),
  // and it takes only messages newer than the `/new` itself (`after`).
  readonly topicNext = new Map<ThreadId, { real: string; q: SpawnQueue; at: number; after: MessageId }>()
  readonly traces: TraceSink | null
  readonly logsTopic: LogsTopic | null
  readonly forensics: ((req: ForensicsRequest) => Promise<string | null>) | null
  readonly debugExtras: (() => Promise<DebugExtras>) | null
  readonly startupChecks: (() => Promise<Check[]>) | null

  constructor(deps: RouterDeps) {
    this.secrets = deps.secrets
    this.ownerId = deps.ownerId
    this.build = deps.build ?? null
    this.schema = deps.schema ?? null
    this.outboundPending = deps.outboundPending ?? (() => 0)
    this.ownerAlias = deps.ownerAlias ?? null
    this.chatApp = deps.chatApp ?? 'telegram'
    this.configGroupId = deps.groupId ?? null
    this.home = deps.home
    this.stateDir = deps.stateDir ?? defaultStateDir(process.env, deps.home)
    this.inboxDir = deps.inboxDir ?? inboxDirOf(deps.home)
    this.socketPath = deps.socketPath
    // Every send the router makes goes through the mute choke point (src/router/mute.ts): outside the traced decorator.
    this.chat = withTopicMute(deps.chat, (threadId) => isThreadMuted(this, threadId))
    this.store = deps.store
    this.platform = deps.platform
    this.agent = deps.agent
    this.backends = { ...deps.agents, claude: deps.agent }
    this.afterStart = deps.afterStart
    this.desk = deps.desk ?? null
    this.ml = deps.ml
    this.clock = deps.clock
    this.audit = deps.audit
    this.logger = deps.logger
    this.chatLog = deps.chatLog ?? null
    this.addons = deps.addons
    this.addonButtons = new ButtonTokens(() => this.clock.now())
    this.usage = deps.usage
    this.e2e = deps.e2e ?? null
    this.traces = deps.traces ?? null
    this.logsTopic = deps.logsTopic ?? null
    this.forensics = deps.forensics ?? null
    this.debugExtras = deps.debugExtras ?? null
    this.startupChecks = deps.startupChecks ?? null
    this.routerAutoStart = deps.routerAutoStart ?? 'confirm'
    this.outboundFiles = deps.outboundFiles ?? 'denylist'
    this.askDelay = deps.askDelay ?? { desk: 60, away: 0 }
    this.startWhenNoSession = deps.startWhenNoSession ?? true
    this.configModel = deps.claudeModel ?? null
    this.defaultAgent = deps.defaultAgent ?? 'claude'
    // The config profile set has no pi or desk default (neither is a profile in the built-in set): claude then.
    this.profiles = deps.profiles ?? resolveProfiles({ claudeModel: deps.claudeModel ?? null, opencodeModel: null, defaultAgent: this.defaultAgent === 'opencode' ? 'opencode' : 'claude' })
    this.backendPool = deps.backends
    if (deps.quotaRefusal) this.quotaRefusal = deps.quotaRefusal
    if (deps.stopSession) this.stopSession = deps.stopSession
    if (deps.sendKeepwarm) this.sendKeepwarm = deps.sendKeepwarm
    if (deps.tmuxOfPid) this.tmuxOfPid = deps.tmuxOfPid
    this.idleCloseMinutes = deps.idleCloseMinutes ?? 60
    this.statusButton = deps.statusButton ?? true
    this.intake = deps.intake
    this.outbox = deps.intake ? (deps.outbox ?? 'memory') : 'memory'
    // Only with a store whose rows live on over a restart (inbox "on" or "keep"): in "shadow" the rows of the last run are
    // ended at start, so a button could not tell whether its message still waits.
    this.buttonRows = deps.buttons === 'durable' && deps.intake?.replays ? deps.intake.messages : null
    if (deps.buttons === 'durable' && !this.buttonRows) this.logger.log('buttons "durable" needs the message store (config inbox "on" or "keep"): buttons stay in memory')
    if (this.outbox !== (deps.outbox ?? 'memory')) this.logger.log(`outbox "${deps.outbox}" needs the message store (inbox); answers go out as with "memory"`)
    this.maxSpawnedSessions = deps.maxSpawnedSessions ?? 12
  }

  // The backend of an agent kind. Throws when the kind has no backend in this router.
  agentOf(kind: AgentKind): AgentBackend {
    const backend = this.backends[kind]
    if (!backend) throw new Error(`no backend for ${kind}`)
    return backend
  }

  // Whether this router runs a backend of the kind (an opencode register is refused when it does not).
  hasAgent(kind: AgentKind): boolean {
    return this.backends[kind] !== undefined
  }

  // The backend of a session: the one of its kind. A key with no registered session gets the Claude backend.
  agentFor(key: SessionKey): AgentBackend {
    const s = this.registry.get(key)
    return s ? this.agentOf(s.agent) : this.agent
  }

  // Every backend, the Claude one first.
  allAgents(): AgentBackend[] {
    const others = Object.entries(this.backends).filter(([kind, b]) => kind !== 'claude' && b !== undefined)
    return [this.agent, ...others.map(([, b]) => b as AgentBackend)]
  }

  // Tells the owner, in the session's topic, that a message did not reach an opencode session (the backend's onDeliveryError).
  async reportDeliveryError(key: SessionKey, reason: string): Promise<void> {
    const s = this.registry.get(key) ?? null
    await say(this, `Couldn't deliver to opencode: ${reason}`, undefined, sendTarget(this, 'answer', s))
  }

  async start(): Promise<void> {
    // Outbound ledger rows older than two days go at start, then every six hours (unref'd timer).
    startLedgerPrune(this.store, () => this.clock.now(), (msg) => this.logger.log(msg))
    // No prompt is pending in a new router, so markers left by the previous one are stale (see restart.ts).
    const stale = clearStaleMarkers()
    if (stale > 0) this.logger.log(`removed ${stale} stale pending marker(s)`)
    this.msgMap = loadMsgMap(this.store.readMsgMap())
    this.locked = this.store.isLocked()
    this.topics = parseTopics(this.store.readTopics())
    this.mutes = parseMutes(this.store.readMutes())
    this.groupId = this.store.readGroupId() ?? this.configGroupId
    this.chat.setHome(this.groupId)
    // Every entry point starts a flow with its own trace id (design §Observability): the logs and audit lines written
    // while it runs carry that id.
    this.chat.onInbound((m) => {
      if (m.album) this.intake?.noteAlbum(m.intakeKeys ?? [], m)
      return runTraced(newTraceId(), () => handleOrReplay(this, m).finally(() => this.intake?.settle(m.intakeKeys ?? [])), m.messageId)
    })
    this.chat.onButton((c) => runTraced(newTraceId(), () => onCallback(this, c).finally(() => this.intake?.settle(c.intakeKeys ?? []))))
    this.chat.onChatEvent((e) => runTraced(newTraceId(), () => onChatEvent(this, e)))
    this.chat.onStarted(() => {
      this.ready = true
      this.chat.setCommands?.(BOT_COMMANDS)
      runTraced(newTraceId(), () => announceBoot(this))
      // The answers the router before left in the outbox go on now that the chat is there (config outbox "durable").
      void runTraced(newTraceId(), () => resumeAtStart(this)).catch((e: unknown) => this.logger.log(`outbox resume failed: ${errMsg(e)}`))
    })
    this.chat.onAccessError?.((reason) => runTraced(newTraceId(), () => onAccessLost(this, reason)))
    // Rows a shadow outbox left open are ended, in every mode (the old path sent them).
    startOutbox(this)
    // Stale keyboards from the last run are stripped (their handlers are gone). The new ones are saved as they come.
    stripStaleKeyboards(this)
    this.chat.onLiveButtons?.((list) => {
      try {
        this.store.writeLiveButtons?.(JSON.stringify(list.map((x) => ({ messageId: x.messageId, dm: x.dm }))))
      } catch (e) {
        this.logger.log(`keyboards not saved: ${(e as Error).message}`)
      }
    })
    // Config `buttons` "durable", before a session can connect: the questions of the last run went back to the desk; its
    // permission prompts stay while they can still be answered.
    void settleOrphans(this).catch((e: unknown) => this.logger.log(`prompts of the last run not settled: ${errMsg(e)}`))
    const socket: SocketHandler = {
      message: (conn, msg) => runTraced(traceFromPayload(msg?.trace) ?? newTraceId(), () => onSocket(this, conn, msg)),
      close: (conn) => onSocketClose(this, conn),
      drop: (d) => runTraced(newTraceId(), () => logSocketDrop(d)),
    }
    for (const backend of this.allAgents()) await backend.start(socket, () => this.routerPids())
    await this.addons?.start()
    // Config `buttons` "durable": the taps the last stop cut off are told, with Do it again (buttons.ts). They are read
    // before the replay, which then says nothing more about those taps.
    const cut = cutOffTaps(this)
    replayAtStart(this)
    void tellInterruptedTaps(this, cut)
    this.chat.start()
    // Folder topics an older build left closed are reopened once (group mode only; see reopenClosedTopics).
    void reopenClosedTopics(this)
    // The built-ins offer on the first start in DM mode (once; not when the owner chose an addon before).
    if (this.groupId === null) await offerBuiltins(this, { dmStart: true })
    this.tidyTimer = this.clock.setTimer(() => void tidyTopicNames(this), TOPIC_TIDY_DELAY_MS)
    this.sweepTimer = this.clock.setRepeating(() => sweep(this), SWEEP_MS)
    this.logger.log(`router ready, socket ${this.socketPath}${this.locked ? ' (LOCKED)' : ''}`)
    if (!this.paired) this.logger.log('not paired yet: run stolik setup; nothing is sent until the owner pairs')
    void this.logsTopic?.ensure()
    void this.runStartupChecks()
    if (this.afterStart) await this.afterStart().catch((e: unknown) => this.logger.log(`after start: ${errMsg(e)}`))
  }

  // The doctor's checks that need no network, run once at start. Failures and warnings are logged, and the Logs topic
  // gets them. A failing check never stops the router.
  async runStartupChecks(): Promise<void> {
    // Start-up notices from the store (a corrupt database moved aside): each one to the owner, once.
    if (!this.paired && this.store.startupNotices.length > 0) {
      this.logger.log(`${this.store.startupNotices.length} start-up notice(s) not sent: not paired yet`)
    }
    for (const notice of this.paired ? this.store.startupNotices : []) {
      await this.chat.sendText(notice).catch((e: unknown) => this.logger.log(`startup notice not sent: ${errMsg(e)}`))
    }
    if (!this.startupChecks) return
    try {
      const checks = await this.startupChecks()
      let bad = 0
      for (const c of checks) {
        if (c.status === 'ok') continue
        bad++
        const msg = `doctor: ${c.title}: ${c.detail}`
        // Privacy findings are logged as plain lines: the Logs topic gets them through the owner's report, once.
        if (c.group === 'privacy') this.logger.log(msg)
        else if (c.status === 'fail') this.logger.error ? this.logger.error(msg, 'doctor') : this.logger.log(msg)
        else warnOrLog(this.logger, msg, 'doctor')
      }
      this.logger.log(bad === 0 ? 'doctor: start-up checks passed' : `doctor: ${bad} start-up check${bad === 1 ? '' : 's'} need attention (stolik doctor for details)`)
      await this.reportPrivacy(checks.filter((c) => c.group === 'privacy'))
    } catch (e) {
      warnOrLog(this.logger, `doctor: start-up checks did not run: ${e instanceof Error ? e.message : String(e)}`, 'doctor')
    }
  }

  // The privacy findings (decision 12): a finding is a warning that is not a "not checked" (those are only logged). The
  // owner gets one message per change in the set of findings, not one per start: the set is kept in the store
  // (`privacy-reported`). An empty set clears it, so a recurrence is posted again. Nothing is posted before the owner pairs.
  async reportPrivacy(checks: Check[]): Promise<void> {
    const findings = checks
      .filter((c) => c.status === 'warn' && !c.detail.startsWith('not checked'))
      .map((c) => ({ id: c.id, title: c.title, detail: c.detail }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const key = findings.length === 0 ? '' : JSON.stringify(findings)
    const stored = this.store.readPrivacyReported()
    if (key === stored) return
    if (findings.length === 0) {
      this.store.writePrivacyReported('')
      this.logger.log('privacy: the chat is private (no findings)')
      return
    }
    if (!this.paired) {
      this.logger.log(`privacy: ${findings.length} finding(s) not posted: not paired yet`)
      return
    }
    const text = [
      'Privacy check: someone other than you may be able to see the bridge chat. Each line names the fix:',
      ...findings.map((f) => `- ${f.title}: ${f.detail}`),
    ].join('\n')
    try {
      await this.chat.sendText(text)
      this.store.writePrivacyReported(key)
    } catch (e: unknown) {
      this.logger.log(`privacy report not sent: ${errMsg(e)}`)
    }
  }

  // Shutdown, in this order: (1) save the message map, and tell the open prompts that the answer is at the desk (urgent
  // edits, waited for up to the drain deadline); (2) stop intake: Telegram polling, then the channel sockets; (3) drain
  // the urgent outbound sends until the deadline, which is half of `budgetMs` from the start; (4) stop the ML worker and
  // the addons, and wait for the addon processes to exit (SIGKILL after a grace period); (5) save again and close the
  // store. The caller releases the router lock after this resolves (shutdownRouter).
  async stop(budgetMs = 10_000): Promise<void> {
    this.stopping = true
    stopOutbox(this)
    const deadline = this.clock.now() + Math.floor(budgetMs / 2)
    saveNow(this)
    // From here on an addon's exit is an intended stop, not a crash (see AddonHost.beginStop).
    this.addons?.beginStop?.()
    // Open approval prompts say the answer is at the desk (their buttons would otherwise outlive the router). The edits
    // are urgent, so they go out ahead of the normal queue; the wait is bounded by the drain deadline.
    await this.withinDeadline(closeOpenApprovals(this).then(() => {}), deadline)
    // Stop polling first: aborting the long poll leaves unconfirmed updates on Telegram's side, so the
    // next router instance receives them instead of them being lost during the restart.
    await this.chat.stop().catch((e: unknown) => this.logger.log(`telegram stop: ${errMsg(e)}`))
    if (this.sweepTimer) this.clock.clearTimer(this.sweepTimer)
    if (this.tidyTimer) this.clock.clearTimer(this.tidyTimer)
    if (this.bootTimer) this.clock.clearTimer(this.bootTimer)
    for (const q of this.spawns.values()) this.clock.clearTimer(q.timer)
    for (const backend of this.allAgents()) {
      try {
        await backend.stop()
      } catch (e) {
        this.logger.log(`agent stop: ${errMsg(e)}`)
      }
    }
    // Telegram adapters that queue sends (QueuedChat) drain their urgent sends for the time left; the others have
    // nothing to drain.
    if (this.chat.drain) {
      const left = Math.max(0, deadline - this.clock.now())
      await this.chat.drain(left).catch((e: unknown) => this.logger.log(`outbound drain: ${errMsg(e)}`))
    }
    this.ml.close()
    try {
      await this.addons?.stop()
    } catch (e) {
      this.logger.log(`addons stop: ${errMsg(e)}`)
    }
    if (this.saveTimer) this.clock.clearTimer(this.saveTimer)
    saveNow(this)
    // The store has no close() on StorePort; the SQLite adapter has one (WAL checkpoint and close).
    const closable = this.store as { close?: () => void }
    try {
      closable.close?.()
    } catch (e) {
      this.logger.log(`store close: ${errMsg(e)}`)
    }
    try {
      this.intake?.close()
    } catch (e) {
      this.logger.log(`message store close: ${errMsg(e)}`)
    }
  }
  // Resolves when `p` does or at the deadline (clock time), whichever comes first. Past the deadline the stop goes on; the
  // sends `p` queued stay in the queue (the drain decides what still goes out).
  private withinDeadline(p: Promise<void>, deadline: number): Promise<void> {
    const left = deadline - this.clock.now()
    if (left <= 0) return Promise.resolve()
    let timer: unknown = null
    const cut = new Promise<void>((resolve) => {
      timer = this.clock.setTimer(resolve, left)
    })
    return Promise.race([p, cut]).finally(() => {
      if (timer !== null) this.clock.clearTimer(timer)
    })
  }
}

// What SIGTERM and SIGINT run (main.ts): Router.stop() within timeoutMs, then the lock is released, then exit 0. The hard
// timer is a plain timer (never unref'd), so it fires even when stop() never settles; it releases the lock and exits too.
export async function shutdownRouter(
  router: Router,
  opts: { timeoutMs: number; release: () => void; exit: (code: number) => void },
): Promise<void> {
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    opts.release()
  }
  const timer = setTimeout(() => {
    router.logger.log(`shutdown did not finish within ${opts.timeoutMs} ms: exiting`)
    release()
    opts.exit(0)
  }, opts.timeoutMs)
  try {
    await router.stop(opts.timeoutMs)
  } catch (e) {
    router.logger.log(`shutdown: ${errMsg(e)}`)
  }
  clearTimeout(timer)
  release()
  opts.exit(0)
}
