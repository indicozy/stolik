// Router /resume: the list of transcripts as buttons, and the tap that resumes one.
import type { PendingResume } from '../shared.ts'
import { atTap, dropShown, endTap, HANDLED_TEXT, keepShown, placeShown, takeTap, type ShownButton } from '../buttons.ts'
import type { ButtonPress } from '../../brain/chat-types.ts'
import type { MessageId, SendTarget } from '../../brain/chat-types.ts'
import { channelSessionFor, listResumable, RESUME_PENDING_CAP, RESUME_PENDING_TTL_MS, resumeCallbackData, resumeLabel, type ResumeItem } from '../../brain/resume.ts'
import { MINUTE } from '../../brain/common.ts'
import { errMsg } from '../log.ts'
import { logOutgoing, say } from '../send.ts'
import { newRouteId } from '../shared.ts'
import { releaseSessionBackend, resumeEnded } from '../spawn.ts'
import { sendTarget } from '../topics.ts'
import type { Session } from '../state.ts'
import { openTopicOfDir } from '../../brain/topics.ts'
import type { Router } from '../core.ts'

// The sessions whose channel is connected now. A registry entry whose channel has gone (its session ended) is not live,
// so its transcript is listed as ended and /resume can start it again.
function channelSessions(router: Router) {
  return router.registry.list().filter((s) => s.hasChannel && router.agentFor(s.key).isConnected(s.key))
}

// The state ids of the pi sessions running now (none when the pi engine is not here).
function piLiveStateIds(router: Router): Set<string> {
  if (!router.hasAgent('pi')) return new Set()
  return router.agentOf('pi').liveStateIds?.() ?? new Set()
}

// /resume: the ended and live agent sessions as buttons, newest first. Reads at most TRANSCRIPT_SCAN_MAX files.
// With a scope (`/resume` typed in a folder topic) only that folder's sessions are listed, in that topic.
export async function sendResumeList(router: Router, replyTo: MessageId, scope?: { cwd: string; to: SendTarget }): Promise<void> {
  const now = router.clock.now()
  const live = router.agent.liveSessionIds()
  const sessions = channelSessions(router)
  const all = await (router.hasAgent('pi') ? Promise.all([router.agent.listTranscripts(), router.agentOf('pi').listTranscripts()]).then(([a, b]) => [...a, ...b]) : router.agent.listTranscripts())
  const entries = scope ? all.filter((e) => e.cwd === scope.cwd) : all
  const channelIds = new Set(entries.map((e) => e.id).filter((id) => channelSessionFor(id, sessions, live) !== undefined))
  const items = listResumable(entries, new Set(live.keys()), channelIds, now, piLiveStateIds(router))
  if (items.length === 0) {
    return scope
      ? say(router, 'No sessions to resume in this folder.', replyTo, scope.to)
      : say(router, 'No agent sessions to resume.', replyTo)
  }
  const id = newRouteId()
  putResume(router, id, items, now, scope?.to)
  const rows = items.map((it, i) => [{ text: resumeLabel(it, now), data: resumeCallbackData(id, i) }])
  keepResume(router, id, rows.flat().map((b) => ({ label: b.text, data: b.data })))
  // The picker is a General message (design §4.2); resuming it uses the folder's topic, not the picker.
  // In a folder topic the picker is sent into that topic, and so is everything its taps send.
  const to = scope ? scope.to : sendTarget(router, 'resume-picker')
  const text = 'Pick a session. Ended ones resume here in tmux.'
  await router.chat
    .sendText(text, { rows, replyTo, ...to })
    .then((msgId) => {
      placeShown(router, 'resume', id, msgId, to.dm === true)
      logOutgoing(router, { kind: 'resume', text, topic_id: to.thread ?? null, tg_message_id: msgId })
    })
    .catch((e) => router.logger.log(`send failed: ${errMsg(e)}`))
}

// Config `buttons` "durable": the list and its buttons as shown are kept as a row (buttons.ts).
function keepResume(router: Router, id: string, shown: ShownButton[]): void {
  const p = router.resumes.get(id)
  if (p) keepShown(router, 'resume', id, p, shown, RESUME_PENDING_TTL_MS, RESUME_PENDING_CAP, p.to ? { to: p.to } : {})
}

// The list a tap is for. With `buttons` in memory: the map, as before. With "durable": the row, read once and put into the
// map, so the tap acts on what the keyboard showed. 'used': a tap took the list already.
function resumeAtTap(router: Router, id: string): 'used' | 'ok' {
  const at = atTap<PendingResume>(router, 'resume', id)
  if (at.state === 'used') return 'used'
  if (at.state === 'live') router.resumes.set(id, at.v)
  else if (at.state === 'gone') router.resumes.delete(id)
  return 'ok'
}

export function putResume(router: Router, id: string, items: ResumeItem[], now: number, to?: SendTarget): void {
  if (router.resumes.size >= RESUME_PENDING_CAP) {
    const oldest = router.resumes.keys().next().value
    if (oldest !== undefined) router.resumes.delete(oldest)
  }
  router.resumes.set(id, { items, createdAt: now, ...(to ? { to } : {}) })
}

// Sessions whose crash was already handled (the sweep and the socket-close check can both see the same one).
const crashNotified = new WeakSet<Session>()

// Automatic resumes of a state id: at most AUTO_RESUME_MAX within AUTO_RESUME_WINDOW_MS. A host that crashes again and
// again after it registers would otherwise restart every few seconds. Kept per router (its clock and its states).
const AUTO_RESUME_MAX = 2
const AUTO_RESUME_WINDOW_MS = 10 * MINUTE
const autoResumes = new WeakMap<Router, Map<string, number[]>>()

// True when one more automatic resume of this state id is allowed now; the resume is then counted.
function autoResumeAllowed(router: Router, stateId: string, now: number): boolean {
  let byState = autoResumes.get(router)
  if (!byState) {
    byState = new Map()
    autoResumes.set(router, byState)
  }
  const recent = (byState.get(stateId) ?? []).filter((t) => now - t < AUTO_RESUME_WINDOW_MS)
  if (recent.length >= AUTO_RESUME_MAX) {
    byState.set(stateId, recent)
    return false
  }
  recent.push(now)
  byState.set(stateId, recent)
  return true
}

// A pi session whose host went away without a close (a crash): resumed at once when its profile says autoResume (up to
// the cap), else one notice with a [Resume] button. Never for a session that was closed (the backend reports no crash then).
export function notifyCrash(router: Router, s: Session): void {
  // A session the router is closing (/close, idle close) is not a crash, whichever path stopped its host.
  if (s.agent !== 'pi' || !router.hasAgent('pi') || crashNotified.has(s) || router.closing.has(s.key)) return
  const crash = router.agentOf('pi').crashed?.(s.key) ?? null
  if (!crash) return
  crashNotified.add(s)
  // The host is gone: its backend slot is given back now, not at the next sweep, so a resume is admitted at a full cap.
  releaseSessionBackend(router, s)
  const now = router.clock.now()
  // The session's folder topic, where its notice and any resume answer go (General when it has none).
  const to = sendTarget(router, 'ask', s)
  const item: ResumeItem = { id: crash.stateId, path: crash.path, cwd: crash.dir, title: crash.project, lastActive: now, state: 'ended', engine: 'pi', profile: crash.profile, readOnly: crash.readOnly }
  if (router.profiles.profiles.get(crash.profile)?.pi?.autoResume && autoResumeAllowed(router, crash.stateId, now)) {
    void resumeEnded(router, item, to)
    return
  }
  const id = newRouteId()
  putResume(router, id, [item], now, to)
  keepResume(router, id, [{ label: 'Resume', data: `rt:u:${id}` }])
  const notice = `pi run in ${crash.project} was interrupted.`
  const button = [[{ text: 'Resume', data: `rt:u:${id}` }]]
  // Config `buttons` "durable": the notice is sent here, so the row of its button gets the message that carries it.
  if (router.buttonRows) {
    void router.chat.sendText(notice, { ...to, rows: button })
      .then((msgId) => placeShown(router, 'resume', id, msgId, to.dm === true))
      .catch((e: unknown) => router.logger.log(`send failed: ${errMsg(e)}`))
    return
  }
  void say(router, notice, undefined, to, button)
}

// The [Resume] button of a crash notice (`rt:u:<id>`): the same resume as a /resume tap.
export async function onCrashResume(router: Router, cb: ButtonPress, pendingId: string): Promise<void> {
  const answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  if (resumeAtTap(router, pendingId) === 'used') return answer(HANDLED_TEXT)
  const p = router.resumes.get(pendingId)
  const item = p?.items[0]
  router.resumes.delete(pendingId)
  if (!p || !item || router.clock.now() - p.createdAt > RESUME_PENDING_TTL_MS) return answer('expired, send /resume again')
  if (!takeTap(router, 'resume', pendingId, cb)) return answer(HANDLED_TEXT)
  try {
    await answer()
    const to = p.to ?? {}
    if (piLiveStateIds(router).has(item.id)) return await say(router, `${item.title} is already running.`, undefined, to)
    return await resumeEnded(router, item, to)
  } finally {
    endTap(router, 'resume', pendingId, 'done')
  }
}

export async function onResumeCallback(router: Router, cb: ButtonPress, r: { pendingId: string; idx: number }): Promise<void> {
  const answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  if (resumeAtTap(router, r.pendingId) === 'used') return answer(HANDLED_TEXT)
  const p = router.resumes.get(r.pendingId)
  const item = p?.items[r.idx]
  if (!p || !item || router.clock.now() - p.createdAt > RESUME_PENDING_TTL_MS) {
    router.resumes.delete(r.pendingId)
    dropShown(router, 'resume', r.pendingId)
    return answer('expired, send /resume again')
  }
  // Config `buttons` "durable": the tap is a claim, so what it starts runs once.
  if (!takeTap(router, 'resume', r.pendingId, cb)) return answer(HANDLED_TEXT)
  try {
    return await resumeTapped(router, p, item, answer)
  } finally {
    endTap(router, 'resume', r.pendingId, 'done')
  }
}

async function resumeTapped(router: Router, p: PendingResume, item: ResumeItem, answer: (t?: string) => Promise<void>): Promise<void> {
  // Replies go where the picker was sent: the folder's topic for a picker typed there, General otherwise.
  const to = p.to ?? {}
  await answer()
  // Checked again on tap: the session may have started or stopped since the list was sent.
  if (item.engine === 'pi') {
    if (piLiveStateIds(router).has(item.id)) return say(router, `${item.title} is already running.`, undefined, to)
    return resumeEnded(router, item, to)
  }
  const live = router.agent.liveSessionIds()
  const channel = channelSessionFor(item.id, channelSessions(router), live)
  if (channel) {
    // In group mode the session's folder has a topic: point there. Without one (DM mode), point to /to.
    const topic = openTopicOfDir(router.topics, channel.cwd)
    const where = topic
      ? `in its topic "${topic.name}". Write there.`
      : `as ${channel.name}. Send to it with /to ${channel.name} <text>, or see /list.`
    return say(router, `${item.title} is already live ${where}`, undefined, to)
  }
  if (live.has(item.id)) {
    return say(router, 'This session is running without Telegram. Use Remote Control: run /rc in that terminal, or open it in the Claude app.', undefined, to)
  }
  return resumeEnded(router, item, to)
}
