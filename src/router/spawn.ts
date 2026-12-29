// Router spawn and resume flow: starts a session in tmux for a queued message or /resume, and flushes the queue on register.
//
// Each start gets a spawn token in the session's tmux environment (STOLIK_SPAWN_TOKEN). The channel echoes it in its
// `register`, and only the register that carries a queue's token takes that queue (its messages, spawned flag and
// resumeOf). A register without a token (an older channel) matches a queue only when its claude process is below that
// queue's tmux pane. A start that times out is stopped (its tmux session is killed); its token stays retired for a while,
// so a register that still arrives is counted as router-started.
import { randomBytes } from 'node:crypto'
import { basename } from 'node:path'
import type { Inbound, MessageId, SendTarget } from '../brain/chat-types.ts'
import type { AgentKind, StartSpec } from '../ports.ts'
import type { ResolvedProfile } from '../brain/profiles.ts'
import { unavailableLine } from '../brain/capabilities.ts'
import { isResumeId, PI_STATE_ID_RE, type ResumeItem } from '../brain/resume.ts'
import { deliver, prepare, send } from './deliver.ts'
import { errMsg } from './log.ts'
import { runTraced, warnOrLog } from '../brain/observe.ts'
import { say, sayMustSee, sayStatus } from './send.ts'
import { inboundTarget } from './topics.ts'
import { dropTopicNext, SPAWN_TIMEOUT_MS, type Prepared, type SpawnQueue } from './shared.ts'
import { flowOf, logStart, settle, settleNotDelivered } from './outcome.ts'
import { crashPoint } from './crashpoint.ts'
import { WAIT_START_FAILED, WAIT_STARTING } from './intake.ts'
import { keepFailed, keepRow } from './keep.ts'
import { askOwner } from './handlers/late.ts'
import type { InboxRow, SessionRef } from '../brain/messages-types.ts'
import { hasDeliverableBody, type Session } from './state.ts'
import type { Router } from './core.ts'
import type { AcquireResult } from './backends.ts'

// A retired token is kept this long after its start was stopped.
export const RETIRED_TOKEN_MS = 60 * 60 * 1000
// Ancestry walk limit for the token-less fallback (the same bound the claude lookup uses).
const MAX_HOPS = 15

export function newSpawnToken(): string {
  return randomBytes(16).toString('hex')
}

// Where the model of a new bot-started session comes from: the `/model` setting in the store, else config claudeModel,
// else nothing (Claude Code's own default).
export type ModelSource = 'bot' | 'config' | 'default'
export function effectiveModel(router: Router): { model: string | null; source: ModelSource } {
  const bot = router.store.defaultModel()
  if (bot !== null) return { model: bot, source: 'bot' }
  if (router.configModel !== null) return { model: router.configModel, source: 'config' }
  return { model: null, source: 'default' }
}

// The profile of the bot's own starts: the default profile (config defaultProfile, else defaultAgent), or claude when this
// router does not run its engine. Every start with no named profile uses it (spawnFor, auto-start, topic starts, buttons).
export function autoStartProfile(router: Router): string {
  const p = router.profiles.profiles.get(router.profiles.defaultName)
  return p && router.hasAgent(p.engine) ? p.name : 'claude'
}

// The profile a start runs with: a Claude start takes the store's `/model` setting over the profile's model.
export function startingProfile(router: Router, profile: ResolvedProfile): ResolvedProfile {
  if (profile.engine !== 'claude') return profile
  const bot = router.store.defaultModel()
  return bot === null ? profile : { ...profile, model: bot }
}

// The announcement of a new session. It is always a new message (never an edit), so each start names its own instance.
// It names the profile unless it is the implicit claude profile (the usual start), and lists the features the engine lacks.
export function startingText(tmuxName: string, project: string, model: string | null, profile: ResolvedProfile | null = null): string {
  const named = profile && !(profile.implicit && profile.engine === 'claude') ? `, profile ${profile.name}` : ''
  const head = `🆕 Starting new instance ${tmuxName} (${project}${model ? `, model ${model}` : ''}${named})…`
  const gaps = profile ? unavailableLine(profile.engine) : null
  return gaps ? `${head}\n${gaps}` : head
}

// What a register belongs to: a queue it takes (`queue`), or a start that was stopped (`late`, counted as spawned).
export type SpawnClaim = { kind: 'queue'; q: SpawnQueue } | { kind: 'late' }

// The spawn a register belongs to, or null. `real` is the realpath of the registering folder, `claudePid` its claude
// process. `agent` is the kind of the registering session: a token only takes a queue of that kind, and only a claude
// register has the pane fallback (an opencode register always carries its token). Pure apart from the platform's
// parent-pid reads.
export function claimSpawn(router: Router, real: string | null, token: string | null, claudePid: number | null, agent: AgentKind = 'claude'): SpawnClaim | null {
  if (token !== null) {
    for (const q of router.spawns.values()) if (q.token === token && q.agent === agent) return { kind: 'queue', q }
    return router.retiredSpawns.has(token) ? { kind: 'late' } : null
  }
  if (agent !== 'claude') return null
  if (real === null || claudePid === null) return null
  const q = router.spawns.get(real)
  if (!q || q.panePid === null) return null
  return isBelow(router, claudePid, q.panePid) ? { kind: 'queue', q } : null
}

// Whether `pid` is a descendant of `ancestor`.
function isBelow(router: Router, pid: number, ancestor: number): boolean {
  let p: number | null = pid
  for (let hop = 0; hop < MAX_HOPS && p !== null && p > 1; hop++) {
    p = router.platform.parentPid(p)
    if (p === ancestor) return true
  }
  return false
}

// Keeps the token of a stopped start until RETIRED_TOKEN_MS has passed.
function retire(router: Router, token: string, real: string): void {
  const now = router.clock.now()
  router.retiredSpawns.set(token, { real, at: now })
  for (const [t, r] of router.retiredSpawns) if (now - r.at > RETIRED_TOKEN_MS) router.retiredSpawns.delete(t)
}

// Options of a start. `announce: false` leaves the start message to the caller (startRouted sends its own, with buttons).
// `onQueued` is called with the queue of a new start, synchronously, before the start (the tmux call) begins: a message
// that arrives during the start can then already find the queue.
// `repeat` marks a message that was cut off before and goes on again: it is sent with the repeat line.
export type SpawnOptions = { announce?: boolean; onQueued?: (q: SpawnQueue) => void; repeat?: boolean }

// What a start runs: a profile by name (default: the router's default profile) and whether it is read-only.
export type StartChoice = { profile?: string; readOnly?: boolean }

// `real` is the resolved project folder (a realpath, see resolveProject). The profile names the engine (claude, opencode)
// and its model; a read-only start runs the engine's plan mode. Returns the tmux session name when one was started, else null.
// The session a start will make, as the message store names it.
function startingRef(q: SpawnQueue): SessionRef {
  return { agent: q.agent, name: q.project, cwd: q.real, backendSessionId: null, spawnToken: q.token, key: null, start: { profile: q.profile, readOnly: q.spec.readOnly } }
}

export async function spawnFor(
  router: Router,
  project: string,
  real: string,
  m: Inbound,
  content: string,
  prepared?: Prepared,
  start: StartChoice = {},
  options: SpawnOptions = {},
): Promise<string | null> {
  const queued = router.spawns.get(real)
  if (queued) {
    queued.items.push({ m, content, prepared, repeat: options.repeat })
    settle(router, m, 'queued', { session: project, reason: WAIT_STARTING, target: startingRef(queued), content })
    await sayStatus(router, `${project} is still starting; your message will be delivered when it connects.`, m.messageId, inboundTarget(router, m))
    return null
  }
  // Mode "keep": a start that is refused keeps the message, with the folder and the rights it was meant for (Retry / Drop).
  const profileName = start.profile ?? autoStartProfile(router)
  const profile = router.profiles.profiles.get(profileName)
  const wanted: SessionRef = {
    agent: profile?.engine ?? 'claude', name: project, cwd: real, backendSessionId: null, spawnToken: null, key: null,
    start: { profile: profileName, readOnly: start.readOnly === true || profile?.readOnly === true },
  }
  const kept = (why: string): Promise<boolean> =>
    keepFailed(router, m, WAIT_START_FAILED, `${project} did not start: ${why}.`, { session: project, target: wanted, content })
  if (!router.agent.isTrusted(real)) {
    if (await kept('the folder has not been trusted yet (open it once at the desk to trust it)')) return null
    settle(router, m, 'refused', { reason: 'not trusted' })
    await sayMustSee(router, `${project} hasn't been trusted yet — open it once at the desk to trust it`, m.messageId, inboundTarget(router, m))
    return null
  }
  if (runningSpawns(router) >= router.maxSpawnedSessions) {
    if (await kept(`${router.maxSpawnedSessions} router-started sessions are already running`)) return null
    settle(router, m, 'refused', { reason: 'session cap' })
    await sayMustSee(router, `Not starting ${project}: ${router.maxSpawnedSessions} router-started sessions are already running.`, m.messageId, inboundTarget(router, m))
    return null
  }
  if (!profile) {
    if (await kept(`there is no profile named ${profileName}`)) return null
    settle(router, m, 'refused', { reason: 'no profile' })
    await sayMustSee(router, `No profile named ${profileName}.`, m.messageId, inboundTarget(router, m))
    return null
  }
  if (!router.hasAgent(profile.engine)) {
    if (await kept(`the ${profile.engine} engine is not available yet`)) return null
    settle(router, m, 'refused', { reason: 'engine' })
    await sayMustSee(router, `The ${profile.engine} engine is not available yet.`, m.messageId, inboundTarget(router, m))
    return null
  }
  // The queue entry is set before the start (no await in between), so a second message for this folder joins it
  // instead of starting a second session, and the entry counts toward the cap while the start is pending.
  const token = newSpawnToken()
  const spec: StartSpec = { project, dir: real, profile: startingProfile(router, profile), readOnly: start.readOnly === true || profile.readOnly, spawnToken: token }
  const q: SpawnQueue = { startedAt: router.clock.now(), project, real, agent: profile.engine, tmuxName: '', items: [{ m, content, prepared, repeat: options.repeat }], timer: null, token, panePid: null, spec, profile: profile.name }
  router.spawns.set(real, q)
  settle(router, m, 'queued', { session: project, reason: WAIT_STARTING, target: startingRef(q), content })
  dropTopicNext(router, (n) => n.real === real)
  options.onQueued?.(q)
  if (profile.backend) {
    if (!(await admitBackend(router, profile.backend, q, m.messageId, inboundTarget(router, m)))) return null
  }
  router.intake?.noteStep(m.intakeKeys ?? [], 'spawn')
  crashPoint('spawn:after-token')
  let tmuxName: string
  try {
    tmuxName = await router.agentOf(q.agent).startSession(spec)
    crashPoint('spawn:after-start')
  } catch (e) {
    await failSpawn(router, real, q, errMsg(e), [])
    return null
  }
  q.tmuxName = tmuxName
  q.panePid = await router.agentOf(q.agent).panePid(tmuxName).catch(() => null)
  // The session may have registered during the start, which flushes and removes the queue: then there is no timeout.
  if (router.spawns.get(real) === q) {
    q.timer = router.clock.setTimer(() => void spawnTimeout(router, real, q), SPAWN_TIMEOUT_MS)
  }
  router.audit.event({ event: 'spawn', project })
  watchStart(router, real, q)
  if (options.announce !== false) {
    const model = q.agent === 'claude' ? spec.profile.model : null
    await sayStatus(router, startingText(tmuxName, project, model, spec.profile), m.messageId, inboundTarget(router, m))
  }
  return tmuxName
}

// Takes the backend slot of a start (its spawn token) before the session starts. A refusal drops the queue, says why and
// points at the default profile. A backend that is down is announced first.
async function admitBackend(router: Router, backend: string, q: SpawnQueue, replyTo: MessageId | undefined, to: SendTarget): Promise<boolean> {
  let result: AcquireResult
  if (router.backendPool === undefined) {
    result = { ok: false, reason: `${backend} is not available here.` }
  } else {
    if (router.backendPool.status(backend).up !== true) await sayStatus(router, `Starting ${backend}…`, replyTo, to)
    result = await router.backendPool.acquire(backend, q.token, q.profile).catch((e: unknown): AcquireResult => ({ ok: false, reason: errMsg(e) }))
  }
  if (result.ok) return true
  if (router.spawns.get(q.real) === q) router.spawns.delete(q.real)
  logStart(router, q.project, q.startedAt, result.reason)
  const def = router.profiles.defaultName
  const hint = def === q.profile ? '' : `\nSend /new @${def} to use ${def} instead.`
  // A start with no message in its queue (/new, /resume) keeps nothing: its refusal is still said.
  const all = q.items.length
  const lost = await keepItems(router, q, 'start refused', `${q.project} did not start: ${result.reason.replace(/\.$/, '')}.${hint}`)
  if (lost.length === 0 && all > 0) return false
  return refusedText(router, result.reason, lost.length, hint, replyTo, to)
}

// The line of a refused start, for the messages that were not kept.
async function refusedText(router: Router, reason: string, items: number, hint: string, replyTo: MessageId | undefined, to: SendTarget): Promise<false> {
  const extra = Math.max(0, items - 1)
  const lost = extra === 0 ? '' : extra === 1 ? ' A queued message wasn\'t delivered.' : ` ${extra} queued messages weren't delivered.`
  await sayMustSee(router, `${reason}${lost}${hint}`, replyTo, to)
  return false
}

// The messages of a start that did not happen. Mode "keep": each one waits as start-failed with the start's folder and
// rights, and the owner is asked under it (`text`; `first` is added to the first one only). Returns the messages that were
// not kept: they end as failed, as without the mode.
async function keepItems(router: Router, q: SpawnQueue, reason: string, text: string, first = ''): Promise<SpawnQueue['items']> {
  const lost: SpawnQueue['items'] = []
  const kept: Array<{ row: InboxRow; m: Inbound }> = []
  for (const it of q.items) {
    const row = keepRow(router, it.m, WAIT_START_FAILED, { session: q.project, target: startingRef(q) })
    if (row) kept.push({ row, m: it.m })
    else {
      settle(router, it.m, 'failed', { session: q.project, reason })
      lost.push(it)
    }
  }
  for (const [i, k] of kept.entries()) await askOwner(router, k.row, k.m, i === 0 ? `${text}${first}` : text)
  return lost
}

// Gives back the backend slot a queued start holds. Idempotent (Backends.release).
export function releaseQueueBackend(router: Router, q: SpawnQueue): void {
  const backend = router.profiles.profiles.get(q.profile)?.backend
  if (backend) router.backendPool?.release(backend, q.token)
}

// Gives back the backend slot of a session that is gone (called where the registry drops it). Idempotent.
export function releaseSessionBackend(router: Router, s: Session): void {
  if (s.backendKey === undefined) return
  // By the key alone: a restored hold may have no profile left, but the backend still holds the key.
  router.backendPool?.releaseKey(s.backendKey)
  s.backendKey = undefined
}

// Watches a router-started session until it registers. If its tmux session disappears first, the start has failed.
function watchStart(router: Router, real: string, q: SpawnQueue): void {
  router.agentOf(q.agent)
    .watchStartup(q.tmuxName, SPAWN_TIMEOUT_MS, () => router.spawns.get(real) !== q, (pane) => { router.logger.log(`start dialog not recognised in ${q.tmuxName}; pane: ${pane.join(' | ')}`); void say(router, `${q.tmuxName} is showing a dialog the bridge does not recognise. Answer it at the desk.`) })
    .then((o) => {
      if (o.kind === 'gone') return failSpawn(router, real, q, `the tmux session ${q.tmuxName} ended before it connected`, o.pane)
    })
    .catch((e) => router.logger.log(`dialog watch failed: ${errMsg(e)}`))
}

// A router-started session that did not start: its queue is removed, a started tmux session is killed, the log gets the
// last lines of its pane, and the chat is told why, with the messages that were queued for it (they were not delivered).
// `q` must still be the queue of `real`; otherwise the start already succeeded or was reported, and nothing is said.
// `label` names the session in the chat (a /resume names its transcript title).
async function failSpawn(
  router: Router,
  real: string,
  q: SpawnQueue,
  reason: string,
  pane: string[],
  label: string = q.project,
  note = '',
): Promise<void> {
  if (router.spawns.get(real) !== q) return
  router.spawns.delete(real)
  logStart(router, label, q.startedAt, reason)
  releaseQueueBackend(router, q)
  if (q.timer !== null) router.clock.clearTimer(q.timer)
  if (q.resumeOf !== undefined) router.resumingIds.delete(q.resumeOf)
  if (q.tmuxName !== '') {
    retire(router, q.token, real)
    await router.agentOf(q.agent).killSession(q.tmuxName).catch(() => {})
  }
  // The forensics file (argv, environment names, pane, claude version) is written first; the message and the log name it.
  const forensicsPath = router.forensics
    ? await router.forensics({ project: q.project, cwd: real, argv: startArgv(router, q, real), tmuxName: q.tmuxName || null, pane, reason })
    : null
  const where = forensicsPath ? ` Forensics: ${forensicsPath}` : ''
  warnOrLog(router.logger, `${label} didn't start: ${reason}${forensicsPath ? `. Forensics: ${forensicsPath}` : ''}`, 'spawn')
  if (pane.length === 0) router.logger.log('  pane: no output')
  for (const line of pane) router.logger.log(`  pane | ${line}`)
  // Mode "keep": the queued messages wait with Retry / Drop, and nothing is said to be lost that is not.
  const all = q.items.length
  const left = await keepItems(router, q, 'start failed', `${label} did not start: ${reason}.${note}`, where)
  if (left.length === 0 && all > 0) return
  const n = left.length
  const lost = n === 0 ? '' : n === 1 ? " The message wasn't delivered." : ` ${n} messages weren't delivered.`
  const first = (left[0] ?? q.items[0])?.m
  await sayMustSee(router, `${label} didn't start: ${reason}.${lost}${note}${where}`, first?.messageId, first ? inboundTarget(router, first) : {})
}

// The command line a start of this queue used (the backend builds it; empty when it has none to show).
function startArgv(router: Router, q: SpawnQueue, _real: string): string[] {
  return router.agentOf(q.agent).startCommand?.(q.spec) ?? []
}

// Router-started sessions: starting ones plus registered ones that the router spawned.
export function runningSpawns(router: Router): number {
  return router.spawns.size + router.registry.list().filter((s) => s.spawned).length
}

// Runs SPAWN_FLUSH_DELAY_MS after the claimed register. If the session has gone away by then, the queue is kept: its next
// registration flushes it, or the spawn timeout reports it.
export async function flushSpawn(router: Router, s: Session, q: SpawnQueue): Promise<void> {
  if (!router.agentFor(s.key).isConnected(s.key)) return
  if (router.spawns.get(q.real) !== q) return
  if (q.timer !== null) router.clock.clearTimer(q.timer)
  router.spawns.delete(q.real)
  if (q.resumeOf !== undefined) router.resumingIds.delete(q.resumeOf)
  s.spawned = true
  s.profile = q.profile
  s.startedWith = { profile: q.profile, readOnly: q.spec.readOnly }
  s.backendKey = q.token
  if (q.tmuxName) router.tmuxBySession.set(s.key, q.tmuxName)
  logStart(router, q.project, q.startedAt, null, s.name)
  for (const it of q.items) {
    // A queued message is delivered under its own flow (trace and message id), not the register's.
    const flow = flowOf(it.m)
    if (it.m.kind === 'text' && !hasDeliverableBody(it)) {
      // It only asked for a session: the start was all of it.
      settle(router, it.m, 'command', { session: s.name, reason: 'session started' })
      continue
    }
    // A repeat is prepared here when it was not yet, so that it can be sent with its mark.
    const work = async () => {
      if (it.prepared) return send(router, s, it.m, it.prepared, { repeat: it.repeat })
      if (!it.repeat) return deliver(router, s, it.m, it.content)
      // No prepared body: prepare says why not when it returns null (the owner was told), so the message ends there.
      const p = await prepare(router, it.m, it.content)
      if (p) await send(router, s, it.m, p, { repeat: true })
      else settleNotDelivered(router, it.m)
    }
    if (flow) await runTraced(flow.trace, work, flow.messageId)
    else await work()
  }
}

// The registration timeout of the start `armed`: the session did not connect in time. Its pane is read for the log first,
// then it is stopped. A queue that is no longer the one that armed the timer (it was replaced) is left alone.
export async function spawnTimeout(router: Router, real: string, armed: SpawnQueue): Promise<void> {
  const q = router.spawns.get(real)
  if (!q || q !== armed) return
  const pane = await router.agentOf(q.agent).paneTail(q.tmuxName).catch(() => [] as string[])
  await failSpawn(router, real, q, `it didn't connect within ${SPAWN_TIMEOUT_MS / 1000} s`, pane, q.project, ' Its tmux session was stopped.')
}

// Starts `claude --resume <id>` (or, for a pi state, a pi host on that state) in tmux, after the same checks /to makes
// (folder, trust, spawn cap, backend). The session is then watched for the development-channels dialog, like a new spawn.
// A Claude resume keeps its profile ('claude'); a pi resume uses the profile it ran under, else the first pi profile.
export async function resumeEnded(router: Router, it: ResumeItem, to: SendTarget = {}): Promise<void> {
  const title = it.title
  const engine: AgentKind = it.engine ?? 'claude'
  if (engine === 'claude' && !isResumeId(it.id)) return sayMustSee(router, `Can't resume ${title}: its session id is not valid.`, undefined, to)
  if (engine === 'pi' && !PI_STATE_ID_RE.test(it.id)) return sayMustSee(router, `Can't resume ${title}: its state id is not valid.`, undefined, to)
  if (router.resumingIds.has(it.id)) return sayMustSee(router, `${title} is already being resumed.`, undefined, to)
  if (router.platform.fileInfo(it.path) === null) {
    return sayMustSee(router, engine === 'pi' ? `Can't resume ${title}: its state is gone.` : `Can't resume ${title}: its transcript is gone.`, undefined, to)
  }
  const real = router.platform.realpath(it.cwd)
  if (real === null || !router.platform.isDirectory(real)) return sayMustSee(router, `Can't resume ${title}: its folder ${it.cwd} no longer exists.`, undefined, to)
  const folder = basename(real)
  if (!router.agent.isTrusted(real)) {
    return sayMustSee(router, `${folder} hasn't been trusted yet — open it once at the desk to trust it`, undefined, to)
  }
  if (router.spawns.has(real)) return sayMustSee(router, `${folder} is still starting; try again in a moment.`, undefined, to)
  if (runningSpawns(router) >= router.maxSpawnedSessions) {
    return sayMustSee(router, `Not resuming ${title}: ${router.maxSpawnedSessions} router-started sessions are already running.`, undefined, to)
  }
  // The profile: Claude always uses 'claude'; pi uses the profile the state ran under when it is a pi one, else the first pi profile.
  let profile: ResolvedProfile | undefined
  if (engine === 'claude') {
    profile = router.profiles.profiles.get('claude')
  } else {
    const named = it.profile !== undefined ? router.profiles.profiles.get(it.profile) : undefined
    profile = named?.engine === 'pi' ? named : [...router.profiles.profiles.values()].find((p) => p.engine === 'pi')
  }
  if (!profile) return sayMustSee(router, `Can't resume ${title}: there is no ${engine} profile.`, undefined, to)
  if (engine !== 'claude' && !router.hasAgent(engine)) return sayMustSee(router, `Can't resume ${title}: the ${engine} engine is not available yet.`, undefined, to)
  // The transcript id and the queue entry are reserved before the start (no await in between), as spawnFor does. Both
  // are released when the session registers or the start fails (failSpawn, flushSpawn, admitBackend).
  router.resumingIds.add(it.id)
  const token = newSpawnToken()
  const spec: StartSpec = { project: folder, dir: real, profile, readOnly: profile.readOnly || (engine === 'pi' ? it.readOnly !== false : false), resumeId: it.id, spawnToken: token }
  const q: SpawnQueue = { startedAt: router.clock.now(), project: folder, real, agent: engine, tmuxName: '', items: [], timer: null, resumeOf: it.id, token, panePid: null, spec, profile: profile.name }
  router.spawns.set(real, q)
  dropTopicNext(router, (n) => n.real === real)
  if (profile.backend) {
    if (!(await admitBackend(router, profile.backend, q, undefined, to))) {
      router.resumingIds.delete(it.id)
      return
    }
  }
  let tmuxName: string
  try {
    tmuxName = await router.agentOf(engine).startSession(spec)
  } catch (e) {
    return failSpawn(router, real, q, errMsg(e), [], title)
  }
  q.tmuxName = tmuxName
  q.panePid = await router.agentOf(engine).panePid(tmuxName).catch(() => null)
  if (router.spawns.get(real) === q) {
    q.timer = router.clock.setTimer(() => void spawnTimeout(router, real, q), SPAWN_TIMEOUT_MS)
  }
  router.audit.event({ event: 'resume', project: folder })
  watchStart(router, real, q)
  await sayStatus(router, `🔁 Resuming ${title} as ${tmuxName} (${folder})…`, undefined, to)
}
