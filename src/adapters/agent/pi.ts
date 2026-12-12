// pi agent backend (stage 6a2): one pi host per session, in its own tmux session (`pi-<project>`). The host (pi-host.js, built
// from pi-host.ts) runs the pi-durable agent against the model server of the profile, loads the stolik skill as its
// instructions and reports to the router socket with the spawn token this backend gives it. Chat messages go in as inbound
// messages on that connection. Trust, transcripts and permissions stay with the Claude backend, so this one has none of them.
// The session state is one SQLite file per session in <stateDir>/pi/. The host gets its whole spec in STOLIK_PI_SPEC (JSON).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { REPO_DIR } from '../../config.ts'
import type { SessionKey } from '../../brain/sessions.ts'
import type { TranscriptMeta } from '../../brain/resume.ts'
import type { AgentBackend, AgentEvent, CrashedSession, SocketConn, SocketHandler, StartSpec } from '../../ports.ts'
import { pidAlive, signal } from '../platform/process.ts'
import { exactTarget, killTmuxSession, paneTail as tmuxPaneTail, paneTailLines, runTmux, startTmux, tmuxNameFor, tmuxPanePid, type ServerLauncher, type StartupOutcome, type TmuxRun } from '../tmux.ts'
import { skillBody } from './opencode.ts'

// The built host script (dist/adapters/agent/pi-host.js, see pi-host.ts).
export const PI_HOST_PATH = join(REPO_DIR, 'dist', 'adapters', 'agent', 'pi-host.js')
// The stolik skill: the same SKILL.md the opencode sessions load; its body is the pi session's instructions.
const SKILL_PATH = join(REPO_DIR, 'opencode', 'skills', 'stolik', 'SKILL.md')
// pi-durable needs this Node or later.
const NODE_MIN = '22.19.0'
// After SIGTERM the host gets this long to stop (its state file is closed on the way out), polled this often.
const STOP_WAIT_MS = 10_000
const STOP_POLL_MS = 250
// A watched startup looks at the pane this often.
const WATCH_POLL_MS = 500

export type PiBackendOptions = {
  // The state folder (per-session state files live in <stateDir>/pi/).
  stateDir: string
  // The router socket the session's host reports to.
  socketPath: string
  tmux?: TmuxRun
  // How the tmux server is started (default: the same launcher as the Claude sessions). Tests pass a plain one.
  launcher?: ServerLauncher
  now?: () => number
  // Test seams: sending a signal, checking a pid, and waiting.
  signal?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => boolean
  alive?: (pid: number) => boolean
  sleep?: (ms: number) => Promise<void>
  // How long a stop waits for the host to exit after SIGTERM (default 10 s).
  stopWaitMs?: number
}

// One pi session: its tmux name, its spawn token, the host pid once it registers, and the turn state its turns reported.
// The state id is the resume key: the state file is <stateDir>/pi/<stateId>.sqlite, and a sidecar <stateId>.json keeps the
// project, folder and profile name a resume needs (the file name alone does not say them).
type PiSession = {
  name: string
  token: string
  key: SessionKey | null
  pid: number | null
  activity: { busy: boolean; lastActiveAt: number } | null
  project: string
  dir: string
  profile: string
  stateId: string
  readOnly: boolean
  // Set before a stop, so a stopped session is not taken for a crash.
  closing: boolean
}

// A state id is a file name: letters, digits, dot, dash, underscore.
const STATE_ID_RE = /^[A-Za-z0-9._-]+$/

// A sidecar that names a spawn token and a tmux session, with its state file present (the fields a record needs).
type Sidecar = { id: string; project: string; dir: string; profile: string; readOnly: boolean; token: string; name: string }

// The valid sidecars of a pi state folder, read synchronously. Whether the tmux session is alive is the caller's check.
function readSidecars(dir: string): Sidecar[] {
  if (!existsSync(dir)) return []
  const out: Sidecar[] = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    const id = f.slice(0, -'.json'.length)
    if (!STATE_ID_RE.test(id) || !existsSync(join(dir, `${id}.sqlite`))) continue
    let meta: { project?: unknown; dir?: unknown; profile?: unknown; readOnly?: unknown; token?: unknown; name?: unknown }
    try {
      meta = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    } catch {
      continue
    }
    const { project, dir: cwd, profile, token, name } = meta
    if (typeof project !== 'string' || typeof cwd !== 'string' || typeof profile !== 'string' || typeof token !== 'string' || typeof name !== 'string' || name === '') continue
    out.push({ id, project, dir: cwd, profile, readOnly: meta.readOnly !== false, token, name })
  }
  return out
}

// The record of a sidecar: no pid and no key yet; the host binds to it when it registers.
function recordOf(s: Sidecar): PiSession {
  return { name: s.name, token: s.token, key: null, pid: null, activity: null, project: s.project, dir: s.dir, profile: s.profile, stateId: s.id, readOnly: s.readOnly, closing: false }
}

// A wait that does not keep the process alive on its own (the router has its own handles).
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

// Whether this Node runs pi-durable: the Node version is new enough and the package resolves.
function piRuntimeOk(): boolean {
  const [maj, min, pat] = process.versions.node.split('.').map(Number)
  const [wMaj, wMin, wPat] = NODE_MIN.split('.').map(Number)
  const newEnough = maj > wMaj || (maj === wMaj && (min > wMin || (min === wMin && pat >= wPat)))
  if (!newEnough) return false
  try {
    createRequire(import.meta.url).resolve('@earendil-works/pi-durable')
    return true
  } catch {
    return false
  }
}

export class PiBackend implements AgentBackend {
  private readonly stateDir: string
  private readonly socketPath: string
  private readonly tmux: TmuxRun
  private readonly launcher: ServerLauncher | undefined
  private readonly now: () => number
  private readonly signal: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => boolean
  private readonly alive: (pid: number) => boolean
  private readonly sleep: (ms: number) => Promise<void>
  private readonly stopWaitMs: number
  // Every session this backend started, by token.
  private readonly records = new Map<string, PiSession>()
  // Session key -> its session, from bindToken (the spawn token the session registered with).
  private readonly bindings = new Map<SessionKey, PiSession>()
  // Session key -> the socket its host registered on (isConnected).
  private readonly connections = new Map<SessionKey, SocketConn>()

  constructor(opts: PiBackendOptions) {
    this.stateDir = opts.stateDir
    this.socketPath = opts.socketPath
    this.tmux = opts.tmux ?? runTmux
    this.launcher = opts.launcher
    this.now = opts.now ?? Date.now
    this.signal = opts.signal ?? signal
    this.alive = opts.alive ?? pidAlive
    this.sleep = opts.sleep ?? sleep
    this.stopWaitMs = opts.stopWaitMs ?? STOP_WAIT_MS
  }

  // Whether the pi backend can run here: pi-durable is installed and this Node is new enough. Static: no state is read.
  static available(): boolean {
    return piRuntimeOk()
  }

  // The pi backend has no socket of its own: its hosts connect to the router socket. The sessions a previous router run left
  // running are reloaded here (restore), so their hosts can bind again after the restart.
  async start(_handler: SocketHandler): Promise<void> {
    await this.restore()
  }

  async stop(): Promise<void> {}

  onEvent(_fn: (e: AgentEvent) => void): void {}

  // A pid here is the pi host process, so a live one is interactive.
  isInteractive(pid: number | null): boolean {
    return pid === null || this.alive(pid)
  }

  sweep(): void {}

  attachSession(key: SessionKey, conn: SocketConn): void {
    this.connections.set(key, conn)
  }

  detachSession(conn: SocketConn): SessionKey | null {
    for (const [key, c] of this.connections) {
      if (c === conn) {
        this.connections.delete(key)
        return key
      }
    }
    return null
  }

  dropSession(key: SessionKey): void {
    this.connections.delete(key)
  }

  bindToken(key: SessionKey, spawnToken: string): void {
    let rec = this.records.get(spawnToken)
    if (!rec) {
      // A host can register before restore() reaches its sidecar. The host is alive, so no tmux check here.
      const s = readSidecars(join(this.stateDir, 'pi')).find((x) => x.token === spawnToken)
      if (!s) return
      rec = recordOf(s)
      this.records.set(spawnToken, rec)
    }
    rec.key = key
    this.bindings.set(key, rec)
  }

  // The pid of the host process of a session (from its register message). Killing a session needs it.
  notePid(key: SessionKey, pid: number): void {
    const rec = this.bindings.get(key)
    if (rec) rec.pid = pid
  }

  // The tmux session of a bound session (its record's name), so the router can stop it by name after a restart.
  tmuxOf(key: SessionKey): string | null {
    return this.bindings.get(key)?.name || null
  }

  // A turn started (busy true) or ended (busy false), as the host reports it. `at` is the epoch ms of that change.
  noteTurn(key: SessionKey, busy: boolean, at: number): void {
    const rec = this.bindings.get(key)
    if (rec) rec.activity = { busy, lastActiveAt: at }
  }

  // The turn state of a session, from its host's turn messages (null until the first one).
  activity(key: SessionKey): { busy: boolean; lastActiveAt: number } | null {
    return this.bindings.get(key)?.activity ?? null
  }

  isConnected(key: SessionKey): boolean {
    return this.connections.has(key)
  }

  // True when the tmux session is one this backend started.
  ownsTmux(name: string): boolean {
    return this.find(name) !== undefined
  }

  // Sends the owner's chat message to the host, which puts its reply header in front of it.
  sendToSession(key: SessionKey, content: string, meta: Record<string, string>): boolean {
    const conn = this.connections.get(key)
    if (!conn) return false
    conn.send({ t: 'inbound', content, meta })
    return true
  }

  // pi has no tool approvals: a permission is never answered here.
  answerPermission(): boolean {
    return false
  }

  respondToAsk(): void {}

  // Starts a pi host in a new tmux session and returns its name. The host registers with the router when it runs.
  async startSession(spec: StartSpec): Promise<string> {
    if (spec.profile.model === null) throw new Error(`profile ${spec.profile.name} has no model`)
    if (spec.profile.pi === null) throw new Error(`profile ${spec.profile.name} has no pi block`)
    const token = spec.spawnToken
    const stateDir = join(this.stateDir, 'pi')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    // The project name is sanitised like the tmux name (a space or a non-ASCII letter is not a file-name character here).
    const stateId = spec.resumeId ?? `${tmuxNameFor(spec.project, '')}-${token.slice(0, 8)}`
    if (!STATE_ID_RE.test(stateId)) throw new Error('pi state id is not a file name')
    const stateFile = join(stateDir, `${stateId}.sqlite`)
    if (spec.resumeId !== undefined && !existsSync(stateFile)) throw new Error(`no pi state for ${stateId}`)
    // The record is stored before the sidecar and the tmux start: the host registers during that start and must find its token.
    // The name is filled in once startTmux returns; a failed start drops the record.
    const rec: PiSession = { name: '', token, key: null, pid: null, activity: null, project: spec.project, dir: spec.dir, profile: spec.profile.name, stateId, readOnly: spec.readOnly, closing: false }
    this.writeSidecar(stateDir, rec)
    const pi = spec.profile.pi
    const piSpec = {
      cwd: spec.dir,
      stateFile,
      model: spec.profile.model,
      readOnly: spec.readOnly,
      resume: spec.resumeId !== undefined,
      pi: { baseUrl: pi.baseUrl, contextWindow: pi.contextWindow, maxTokens: pi.maxTokens, apiKeyEnv: pi.apiKeyEnv },
      instructions: skillBody(readFileSync(SKILL_PATH, 'utf8')),
    }
    this.records.set(token, rec)
    let name: string
    try {
      name = await startTmux(spec.project, spec.dir, [], this.tmux, token, this.launcher, {
        prefix: 'pi-',
        socket: this.socketPath,
        command: [process.execPath, PI_HOST_PATH],
        env: [`STOLIK_PI_SPEC=${JSON.stringify(piSpec)}`],
      })
    } catch (e) {
      this.forget(rec)
      throw e
    }
    rec.name = name
    this.writeSidecar(stateDir, rec)
    // A tmux name is reused after its session ended: an older sidecar still naming it no longer owns it.
    this.releaseName(stateDir, name, stateId)
    // A start under a name or state id an older record has is a resume of it: the old record is dropped, so /close and the crash check see only the new host.
    for (const old of [...this.records.values()]) if (old !== rec && (old.name === name || old.stateId === stateId)) this.forget(old)
    return name
  }

  // The command a start runs, for forensics: the host script (the spec is not shown).
  startCommand(): string[] {
    return [process.execPath, PI_HOST_PATH]
  }

  // Stops the host: SIGTERM when its pid is known, wait up to the stop limit for it to exit, then end the tmux session.
  // The record is forgotten either way.
  async killSession(name: string): Promise<void> {
    const rec = this.find(name)
    const pid = rec?.pid ?? null
    if (rec) rec.closing = true
    if (pid !== null && this.alive(pid)) {
      this.signal(pid, 'SIGTERM')
      const deadline = this.now() + this.stopWaitMs
      while (this.alive(pid) && this.now() < deadline) await this.sleep(STOP_POLL_MS)
    }
    await killTmuxSession(name, this.tmux)
    if (rec) {
      // The session is ended: its sidecar no longer names a tmux session, so a restart does not reload it.
      rec.name = ''
      this.writeSidecar(join(this.stateDir, 'pi'), rec)
      this.forget(rec)
    }
  }

  // The session under a key when it died without a stop: it is still recorded, not closing and not connected. Pure: nothing is forgotten.
  crashed(key: SessionKey): CrashedSession | null {
    const rec = this.bindings.get(key)
    if (!rec || rec.closing || this.connections.has(key)) return null
    return { project: rec.project, dir: rec.dir, profile: rec.profile, stateId: rec.stateId, path: join(this.stateDir, 'pi', `${rec.stateId}.sqlite`), readOnly: rec.readOnly }
  }

  // State ids of the bound sessions that are connected and not closing (the live ones for /resume).
  liveStateIds(): Set<string> {
    const ids = new Set<string>()
    for (const [key, rec] of this.bindings) if (this.connections.has(key) && !rec.closing) ids.add(rec.stateId)
    return ids
  }

  panePid(name: string): Promise<number | null> {
    return tmuxPanePid(name, this.tmux)
  }

  paneTail(name: string): Promise<string[]> {
    return tmuxPaneTail(name, this.tmux)
  }

  // Polls until the router sees the session register (done), the tmux session is gone (gone), or the time is up (timeout).
  async watchStartup(name: string, timeoutMs: number, isRegistered: () => boolean): Promise<StartupOutcome> {
    const deadline = this.now() + timeoutMs
    let pane: string[] = []
    while (this.now() < deadline) {
      await this.sleep(WATCH_POLL_MS)
      if (isRegistered()) return { kind: 'done' }
      const cap = await this.tmux('tmux', ['capture-pane', '-p', '-t', exactTarget(name)])
      if (cap.code !== 0) return { kind: 'gone', pane }
      pane = paneTailLines(cap.stdout)
    }
    return { kind: 'timeout', pane }
  }

  liveSessionIds(): Map<string, number> {
    return new Map()
  }

  // Every pi state file with its sidecar, newest first. A state without a sidecar is skipped.
  async listTranscripts(): Promise<TranscriptMeta[]> {
    const dir = join(this.stateDir, 'pi')
    if (!existsSync(dir)) return []
    const out: TranscriptMeta[] = []
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.sqlite')) continue
      const id = f.slice(0, -'.sqlite'.length)
      const sidecar = join(dir, `${id}.json`)
      if (!STATE_ID_RE.test(id) || !existsSync(sidecar)) continue
      let meta: { project?: unknown; dir?: unknown; profile?: unknown; readOnly?: unknown }
      try {
        meta = JSON.parse(readFileSync(sidecar, 'utf8'))
      } catch {
        continue
      }
      if (typeof meta.dir !== 'string' || typeof meta.project !== 'string') continue
      const path = join(dir, f)
      const profile = typeof meta.profile === 'string' ? meta.profile : undefined
      // A sidecar without readOnly (written before the field existed) resumes read-only: the safe default.
      out.push({ id, path, cwd: meta.dir, title: meta.project, mtime: statSync(path).mtimeMs, entrypoint: 'pi', profile, readOnly: meta.readOnly !== false })
    }
    return out.sort((a, b) => b.mtime - a.mtime)
  }

  isTrusted(): boolean {
    return false
  }

  trustedFolders(): string[] {
    return []
  }

  // Reloads the records of sessions a previous router run started: a sidecar that names a token and a tmux session, whose state
  // file exists and whose tmux session is still alive. The record has no pid yet; the host binds to it when it registers again.
  // A sidecar whose tmux session is gone is not reloaded: its session stays an ended transcript for /resume.
  private async restore(): Promise<void> {
    for (const s of readSidecars(join(this.stateDir, 'pi'))) {
      if (this.records.has(s.token)) continue
      const probe = await this.tmux('tmux', ['has-session', '-t', `=${s.name}`]).catch(() => null)
      if (probe?.code !== 0) continue
      // A host may have bound its token while the probe ran (bindToken makes the record then): keep that one.
      if (this.records.has(s.token)) continue
      this.records.set(s.token, recordOf(s))
    }
  }

  // Writes the sidecar <stateId>.json: what a resume needs, plus the spawn token and tmux name a restarted router reloads the record from.
  private writeSidecar(stateDir: string, rec: PiSession): void {
    writeFileSync(join(stateDir, `${rec.stateId}.json`), JSON.stringify({ project: rec.project, dir: rec.dir, profile: rec.profile, readOnly: rec.readOnly, token: rec.token, name: rec.name }), { mode: 0o600 })
  }

  // Clears the tmux name from the sidecars of the other sessions (keepId is the session that took it).
  private releaseName(stateDir: string, name: string, keepId: string): void {
    for (const f of readdirSync(stateDir)) {
      if (!f.endsWith('.json') || f.slice(0, -'.json'.length) === keepId) continue
      const path = join(stateDir, f)
      let meta: Record<string, unknown>
      try {
        meta = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        continue
      }
      if (meta.name !== name) continue
      writeFileSync(path, JSON.stringify({ ...meta, name: '' }), { mode: 0o600 })
    }
  }

  private find(name: string): PiSession | undefined {
    // Newest first: a resumed host is recorded after the crashed one it replaces.
    const recs = [...this.records.values()]
    for (let i = recs.length - 1; i >= 0; i--) if (recs[i].name === name) return recs[i]
    return undefined
  }

  // Drops a session's records (its token, its key binding and its connection).
  private forget(rec: PiSession): void {
    this.records.delete(rec.token)
    if (rec.key !== null) {
      if (this.bindings.get(rec.key) === rec) this.bindings.delete(rec.key)
      this.connections.delete(rec.key)
    }
  }
}
