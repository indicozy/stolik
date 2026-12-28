// Closing a session: the idle sweep (warning, then close) and the owner's request. A session's process is stopped the
// way it was started: a tmux session by its name, anything else by signal, and its terminal window goes too when that
// window hosted nothing else.
import { labelOf } from '../brain/sessions.ts'
import { readFileSync } from 'node:fs'
import { latestTranscriptMtime, transcriptPath } from '../adapters/transcripts.ts'
import { keepwarmUntil } from '../adapters/keepwarm.ts'
import { ChatError, type ButtonPress } from '../brain/chat-types.ts'
import { MINUTE } from '../brain/common.ts'
import { activityVerdict, idleVerdict, type IdleVerdict } from '../brain/idle.ts'
import { logSessionOut } from './approvals.ts'
import { errMsg } from './log.ts'
import type { Router } from './core.ts'
import { dropTopicNext, IDLE_WARN_MS, type IdleWarning } from './shared.ts'
import type { Session } from './state.ts'
import { inTopic, sendTarget } from './topics.ts'
import { clearStatusButton } from './handlers/status-button.ts'
import { advance } from './reactions.ts'
import { sayStatus } from './send.ts'

// After SIGTERM, a claude process still alive this long later is killed with SIGKILL.
export const CLOSE_KILL_MS = 10_000

// Callback data of the warning's [Keep open] button. Telegram allows 64 bytes; a longer key gets no warning at all.
const KEEP_OPEN_PREFIX = 'ic:k:'
const KEEP_OPEN_MAX_BYTES = 64

export function parseIdleKeepCallback(data: string): string | null {
  const m = /^ic:k:(.+)$/.exec(data)
  return m ? m[1] : null
}

// Closes a session once. The key stays in router.closing until the session leaves the registry, so the sweep and a
// request cannot both close it while the process is still dying. Returns false when nothing could be closed.
export async function closeSession(router: Router, s: Session, reason: 'idle' | 'request'): Promise<boolean> {
  if (router.closing.has(s.key)) return false
  // A desk session is detached, not closed: its opencode session keeps running.
  if (s.agent === 'opencode-desk' && router.desk) return detachDesk(router, s)
  const tmux = router.tmuxBySession.get(s.key)
  if (tmux === undefined && s.pid === null) return false
  router.closing.add(s.key)
  dropTopicNext(router, (n) => n.q.token === s.backendKey)
  clearWarning(router, s)
  void clearStatusButton(router, s.key)
  // A closed session says so in its own notice; the "terminated before it finished answering" notice would repeat it.
  s.pendingTg = null
  s.phoneTurn = false
  s.phoneQueued = false
  s.taskTurn = false
  advance(router, s, 'idle')
  const others = stillOpenHere(router, s)
  const tail = others.length > 0 ? '/resume brings this one back.' : 'Send a message here to start a new session; /resume brings this one back.'
  const what = reason === 'idle' ? `Closed after ${router.idleCloseMinutes} min idle.` : 'Closed on request.'
  const text = `[${labelOf(s)}] ${what} ${tail}${stillOpenLine(others)}`
  const logKind = reason === 'idle' ? 'idle-close' : 'close-request'
  // The notice is not awaited: it waits in the outbound queue, and the process must not wait for it.
  // The end notice is a status notice: silent. (The idle-close warning below is default level.)
  const notice = inTopic(router, s, sendTarget(router, 'idle-close', s), (t) => router.chat.sendText(text, { ...t, level: 'silent' }))
    .then(({ value, to }) => logSessionOut(router, s, to, logKind, text, value))
    .catch((e) => router.logger.log(`close notice failed: ${errMsg(e)}`))
  if (tmux !== undefined) {
    await router.stopSession(tmux).catch(() => false)
  } else if (s.pid !== null) {
    stopClaude(router, s.pid)
  }
  await notice
  return true
}

// /close of a desk session: the desk stops watching it and the registry entry goes. Nothing is killed. The opencode session
// is kept, and it is not attached again on its next turn (desk-attach.ts refuse) until a /oc tap attaches it.
async function detachDesk(router: Router, s: Session): Promise<boolean> {
  const to = sendTarget(router, 'idle-close', s)
  const others = stillOpenHere(router, s)
  router.desk?.detach(s.key)
  dropTopicNext(router, (n) => n.q.token === s.backendKey)
  router.registry.remove(s.key)
  await sayStatus(router, `[${labelOf(s)}] Detached (the opencode session itself is kept).${stillOpenLine(others)}`, undefined, to)
  return true
}

// The other live sessions of `s`'s folder that stay open when `s` goes: not `s`, and not already closing.
function stillOpenHere(router: Router, s: Session): string[] {
  return router.registry.list().filter((x) => x.cwd === s.cwd && x.key !== s.key && !router.closing.has(x.key)).map((x) => labelOf(x))
}

// The second line of a close notice, naming the sessions still open in the folder ('' when there are none).
function stillOpenLine(names: readonly string[]): string {
  return names.length > 0 ? `\nStill open here: ${names.join(', ')}.` : ''
}

// SIGTERM now; after CLOSE_KILL_MS, SIGKILL if still alive, then the terminal window. The window's pid is read before the
// signal, while the process tree still shows it. The window is closed only when the shell that ran claude has no children
// left (a shell still running something keeps its window open). With `terminal -e claude`, the parent is the terminal.
function stopClaude(router: Router, pid: number): void {
  const term = router.platform.terminalWindowPid(pid)
  const parent = router.platform.parentPid(pid)
  router.platform.signal(pid, 'SIGTERM')
  router.clock.setTimer(() => {
    if (router.platform.pidAlive(pid)) router.platform.signal(pid, 'SIGKILL')
    if (term === null || parent === null) return
    const holder = parent === term ? term : parent
    const left = router.platform.childPids(holder)
    if (left !== null && left.length === 0) router.platform.signal(term, 'SIGTERM')
  }, CLOSE_KILL_MS)
}

// The idle sweep, from the router's periodic sweep. A session idle for idleCloseMinutes - 5 min gets the warning (once).
// It is closed once the warning is IDLE_WARN_MS old and the session is still idle at the full limit. Any busy verdict
// clears the warning, so a session that became busy is not closed on the old warning.
// An idle opencode desk session takes no warning: it is released from the registry at the limit (releaseIdleDesk).
export function sweepIdle(router: Router, now: number): void {
  const minutes = router.idleCloseMinutes
  if (minutes === 0) return
  const live = router.registry.list()
  const liveKeys = new Set(live.map((s) => s.key))
  for (const key of router.closing) if (!liveKeys.has(key)) router.closing.delete(key)
  for (const key of router.transcriptVerdict.keys()) if (!liveKeys.has(key)) router.transcriptVerdict.delete(key)
  const idleMs = minutes * MINUTE
  for (const s of live) {
    if (s.agent === 'opencode-desk' && router.desk) {
      releaseIdleDesk(router, s, now, idleMs)
      continue
    }
    if (s.pid === null || router.closing.has(s.key)) continue
    const warning = router.idleWarned.get(s.key)
    const soon = idleCheck(router, s, s.pid, now, Math.max(0, idleMs - IDLE_WARN_MS))
    if (!soon.idle) {
      if (warning) dropWarning(router, s, soon.reason)
      continue
    }
    if (!warning) {
      warnIdle(router, s, now, minutes)
      continue
    }
    // A warning still in flight (messageId null) has not reached the owner yet, so it cannot arm the close. An uncertain one
    // (a transient send failure) may have reached it, so it does arm the close.
    if ((warning.messageId === null && !warning.uncertain) || now - warning.at < IDLE_WARN_MS) continue
    const due = idleCheck(router, s, s.pid, now, idleMs)
    if (due.idle) void closeSession(router, s, 'idle')
    else dropWarning(router, s, due.reason)
  }
}

// An idle opencode desk session leaves the registry: the desk stops watching it (it may attach again on its next turn).
// Nothing is said or killed. A session the desk still tracks in a turn (inTurn, and its service connected) is kept; a
// stale inTurn with the service down does not keep it. A failure is logged and the sweep goes on.
function releaseIdleDesk(router: Router, s: Session, now: number, idleMs: number): void {
  if (now - Math.max(s.lastActive, s.lastSentAt) < idleMs) return
  try {
    if (s.inTurn && router.agentFor(s.key).isConnected(s.key)) return
    router.desk?.release(s.key)
    dropTopicNext(router, (n) => n.q.token === s.backendKey)
    router.registry.remove(s.key)
    router.logger.log(`idle desk session released: ${s.name}; lastActive ${isoOrNever(s.lastActive)} by ${s.lastActiveBy}`)
  } catch (e) {
    router.logger.log(`idle desk release failed for ${s.name}: ${errMsg(e)}`)
  }
}

// The verdict for one session. The process tree and the transcript mtime are read first; the transcript text is read
// only when everything else already says idle, so a busy session never pays for reading its transcript.
// A session kept busy by a pending wake-up stays so for as long as its transcript does not change: its verdict is kept
// per mtime, so the sweep (every 30 s) does not read the same file again. The keep-warm window is read on every call and
// checked before the cache: a window opened later (a ping does not touch the transcript) is seen at once, and a verdict
// is only kept when the window was closed, so a window that ended is not kept busy either.
function idleCheck(router: Router, s: Session, pid: number, now: number, idleMs: number): IdleVerdict {
  // A backend with a turn feed (opencode) says busy or idle itself; a session of another kind has no transcript to read.
  const backend = router.agentFor(s.key)
  if (s.agent !== 'claude' && backend.activity) {
    const act = backend.activity(s.key)
    return activityVerdict({
      busy: act?.busy ?? null,
      lastActiveAt: act?.lastActiveAt ?? null,
      lastActive: s.lastActive,
      lastSentAt: s.lastSentAt,
      now,
      idleMs,
    })
  }
  const base = {
    // The raw flag, not turnBusy: a turn whose Stop hook never came is busy until its idle_prompt, not after 15 minutes.
    inTurn: s.inTurn,
    procs: descendantsOf(router, pid),
    now,
    idleMs,
    lastActive: s.lastActive,
    lastSentAt: s.lastSentAt,
    latestTranscriptMtime: transcriptMtime(router, s),
    keepwarmUntil: keepwarm(router, s),
  }
  const beforeText = idleVerdict({ ...base, transcriptText: '' })
  if (!beforeText.idle) return beforeText
  const mtime = base.latestTranscriptMtime
  if (mtime === null) return beforeText
  const kept = router.transcriptVerdict.get(s.key)
  if (kept && kept.backendSessionId === s.backendSessionId && kept.mtime === mtime) return kept.verdict
  const text = readTranscript(router, s)
  const verdict = idleVerdict({ ...base, transcriptText: text })
  // Only a transcript that was read is kept: an unreadable one is asked again on the next sweep.
  if (text !== null) router.transcriptVerdict.set(s.key, { backendSessionId: s.backendSessionId, mtime, verdict })
  return verdict
}

// Each read fails closed: an error is the same as an unreadable source, which the verdict counts as busy.
function descendantsOf(router: Router, pid: number): Array<{ pid: number; argv: string[] }> | null {
  try {
    return router.platform.descendants(pid)
  } catch {
    return null
  }
}

function transcriptMtime(router: Router, s: Session): number | null {
  try {
    return latestTranscriptMtime(router.home, s.cwd, s.backendSessionId)
  } catch {
    return null
  }
}

// The cache-tax keep-warm deadline of a session, or null. The reader never throws; a failure counts as no window.
function keepwarm(router: Router, s: Session): number | null {
  try {
    return keepwarmUntil(router.home, s.backendSessionId)
  } catch {
    return null
  }
}

function readTranscript(router: Router, s: Session): string | null {
  try {
    const path = transcriptPath(router.home, s.cwd, s.backendSessionId)
    return path === null ? null : readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function warnIdle(router: Router, s: Session, now: number, minutes: number): void {
  const data = `${KEEP_OPEN_PREFIX}${s.key}`
  // No button, no warning, and so no close: a session the owner cannot keep open is not closed.
  if (Buffer.byteLength(data) > KEEP_OPEN_MAX_BYTES) return
  const text = `💤 [${labelOf(s)}] Closing this session in 5 min (idle ${minutes} min).`
  // Set before the send, so a sweep that runs while the send is in flight does not warn twice.
  const entry: IdleWarning = { messageId: null, at: now, text }
  router.idleWarned.set(s.key, entry)
  inTopic(router, s, sendTarget(router, 'idle-close', s), (t) =>
    router.chat.sendText(text, { rows: [[{ text: 'Keep open', data }]], ...t }),
  )
    .then(({ value, to }) => {
      if (router.idleWarned.get(s.key) === entry) {
        entry.messageId = value
      } else {
        // Activity came while the warning was in flight: its button comes off now.
        void router.chat.editRows(value, text, []).catch(() => {})
      }
      logSessionOut(router, s, to, 'idle-warning', text, value)
      router.logger.log(`idle warning sent for ${s.name}; lastActive ${isoOrNever(s.lastActive)} by ${s.lastActiveBy}`)
    })
    .catch((e) => {
      // A transient failure may have delivered the message: the entry stays (no resend), uncertain, and arms the close.
      if (e instanceof ChatError && e.transient) {
        entry.uncertain = true
        router.logger.log(`idle warning send uncertain for ${s.name}: ${errMsg(e)}`)
        return
      }
      if (router.idleWarned.get(s.key) === entry) router.idleWarned.delete(s.key)
      router.logger.log(`idle warning failed: ${errMsg(e)}`)
    })
}

// A warning dropped because the session is occupied: logged with what last reset the idle clock, so a repeat can be traced.
function dropWarning(router: Router, s: Session, reason: string): void {
  const transcript = transcriptMtime(router, s)
  router.logger.log(
    `idle warning dropped for ${s.name}: ${reason}; lastActive ${isoOrNever(s.lastActive)} by ${s.lastActiveBy}, lastSentAt ${isoOrNever(s.lastSentAt)}, transcript ${transcript === null ? 'null' : new Date(transcript).toISOString()}`,
  )
  clearWarning(router, s)
}

function isoOrNever(ms: number): string {
  return ms === 0 ? 'never' : new Date(ms).toISOString()
}

// Drops the warning and its button. The message keeps its text (with `note`, if given).
function clearWarning(router: Router, s: Session, note?: string): void {
  const warning = router.idleWarned.get(s.key)
  if (!warning) return
  router.idleWarned.delete(s.key)
  // In flight (messageId null): warnIdle takes the button off when the send lands.
  if (warning.messageId === null) return
  const text = note ? `${warning.text}\n\n${note}` : warning.text
  void router.chat.editRows(warning.messageId, text, []).catch(() => {})
}

// [Keep open]: the session's idle time starts again, and the warning goes.
export async function onIdleKeepOpen(router: Router, cb: ButtonPress, key: string): Promise<void> {
  const s = router.registry.list().find((x) => String(x.key) === key)
  if (!s) return router.chat.ackButton(cb.pressId, 'That session is no longer running.').catch(() => {})
  if (router.closing.has(s.key)) return router.chat.ackButton(cb.pressId, 'Already closing.').catch(() => {})
  s.lastActive = router.clock.now()
  s.lastActiveBy = 'keep-open'
  clearWarning(router, s, 'Kept open.')
  return router.chat.ackButton(cb.pressId, 'Kept open').catch(() => {})
}
