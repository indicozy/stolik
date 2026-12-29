// Router plain messages in General (design §4.4). In order: (1) the 30-minute rule: the one session active in the last 30
// minutes gets the message, with "wrong one?". (2) A name in the text (src/brain/route-match.ts): a live session or folder
// it names gets the message; a folder with no live session is offered as [Full] [👁 Read-only] [Other…], or started at
// once in auto mode when its name leads the message (quota permitting, one per 5 minutes). (3) The route addon (the local
// model) only preselects: "Send to <session>?" or "Start <folder>?" with one-tap buttons. (4) Buttons: each open session,
// New…, quick, read, web. Forwarded messages skip (1) to (3) and get the buttons. Config routerAutoStart "off" skips
// (2) and (3). quick, read and web are handed to the modes addon through its prefix dispatch (addons.general); with no
// addon they say which addon would answer it (or "not installed"). New… opens the folder picker. Also the prefix
// "new <project>:" (startNewFromPrefix) and a profile word such as "oc <project>:" (startProfileFromPrefix). Every decision is audited as a
// `route` event.
import { atTap, choiceMade, dropShown, endTap, HANDLED_TEXT, keepShown, rowsOf, takeTap, type ShownButton } from '../buttons.ts'
import { findSession, rightsFit } from '../dispatch.ts'
import { goOnLate } from '../replay.ts'
import { ROUTE_PENDING_CAP, ROUTE_PENDING_TTL_MS } from '../../brain/route.ts'
import type { ButtonRow, InboxRow, SessionRef } from '../../brain/messages-types.ts'
import { WAIT_CHOICE } from '../intake.ts'
import { labelOf } from '../../brain/sessions.ts'
import { basename, join } from 'node:path'
import type { ButtonPress, Inbound } from '../../brain/chat-types.ts'
import type { MessageId } from '../../brain/chat-types.ts'
import { autoStartAllowed, folderPage, lastActivity, orderFolders, plainTarget } from '../../brain/route.ts'
import { hasUserProfiles, profileByWord } from '../../brain/profiles.ts'
import { PROFILE_NAME_RE } from '../../config.ts'
import { nameHit, quoteData } from '../../brain/route-match.ts'
import type { RoutePayload } from '../../ports.ts'
import { startableDirs, prepare, send, deliverable } from '../deliver.ts'
import { errMsg } from '../log.ts'
import { recordMsg, logRouteDecision, say } from '../send.ts'
import { inboundTarget } from '../topics.ts'
import { newRouteId, type Answer, type Prepared, type RoutePending } from '../shared.ts'
import { autoStartProfile, releaseQueueBackend, spawnFor, startingProfile, startingText } from '../spawn.ts'

export { autoStartProfile }
import { tmuxNameFor } from '../../adapters/tmux.ts'
import {
  FORWARD_PREFIX, askOrder, folderLabels, folderPageRows, idleRows, noFolderText, launchRows, pickerRows, profileRows, resolveProject, routeRows, sendRows, startRows, availableProfiles, type LaunchProfile,
  type RouteCallback, type RouteMode, type Rows, type Session,
} from '../state.ts'
import type { Router } from '../core.ts'
import { onCrashResume } from './resume.ts'
import { openInbound, sessionRef, settle, settleNotDelivered } from '../outcome.ts'

export const OC_UNAVAILABLE_TEXT = 'opencode is not available here.'
export const OC_USAGE = 'Usage: oc <name>: <text>. <name> is a trusted folder.'
export const ASK_TEXT = 'Which one?'
export const NO_SESSION_TEXT = 'No session can take it right now. Start one with New…, or ask quick, read or web.'

// The master folder: the first of the folder picker.
export function masterDir(router: Router): string {
  return join(router.home, 'Documents', 'projects', 'master')
}

// The newest transcript time per folder (ms), from the agent's transcript list.
export async function folderRecency(router: Router): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (const t of await router.agent.listTranscripts()) out.set(t.cwd, Math.max(out.get(t.cwd) ?? 0, t.mtime))
  return out
}

// Every trusted folder for the picker, in its order (master first, then recent activity, then by path).
export async function pickerFolders(router: Router): Promise<string[]> {
  return orderFolders(startableDirs(router), masterDir(router), await folderRecency(router))
}

// The short name of a folder on the buttons (parent/basename where two folders share a basename).
async function folderLabel(router: Router, dir: string): Promise<string> {
  return folderLabels(await pickerFolders(router)).get(dir) ?? basename(dir)
}

function pickerText(page: number, pages: number): string {
  return pages > 1 ? `${FOLDER_TEXT} (page ${page + 1} of ${pages})` : FOLDER_TEXT
}

// A plain General message (already prepared: media downloaded, transcript read). Forwarded messages get the buttons only.
export async function routeByContent(router: Router, candidates: Session[], m: Inbound, content: string, pre?: Prepared): Promise<void> {
  const prepared = pre ?? (await prepare(router, m, content))
  if (!prepared) return settleNotDelivered(router, m)
  const live = deliverable(router)
  const alive = candidates.filter((s) => live.includes(s))
  if (m.forwarded) {
    router.audit.event({ event: 'route', decision: 'buttons', source: 'buttons', candidates: alive.length, reason: 'forwarded' })
    return askWhich(router, alive, m, prepared)
  }
  const target = plainTarget(alive, router.clock.now())
  if (target) {
    router.audit.event({ event: 'route', decision: 'forward', source: 'rule', session: target.name, candidates: alive.length, reason: 'the only session active in 30 minutes' })
    return forwardPlain(router, target, m, prepared)
  }
  // With no live session at all (and the message is not a reply), a folder hit or a model pick starts at once, quota permitting.
  const startNow = startsWhenNoSession(router, live, m)
  if (router.routerAutoStart !== 'off') {
    if (await routeByName(router, live, alive, m, prepared, startNow)) return
    if (await routeViaModel(router, live, alive, m, prepared, startNow)) return
  }
  router.audit.event({ event: 'route', decision: 'buttons', source: 'buttons', candidates: alive.length })
  return askWhich(router, alive, m, prepared)
}

// Config startWhenNoSession: with no live session at all, and the message is not a reply to a message, a folder may be
// started by the router itself (the same as routerAutoStart "auto" for any folder hit).
export function startsWhenNoSession(router: Router, live: Session[], m: Inbound): boolean {
  return router.startWhenNoSession && live.length === 0 && m.replyToId === null
}

// The name in the text: a live session or a trusted folder it names. True when the message was handled.
async function routeByName(router: Router, live: Session[], alive: Session[], m: Inbound, prepared: Prepared, startNow: boolean): Promise<boolean> {
  const folders = await pickerFolders(router)
  const labels = folderLabels(folders)
  const hit = nameHit({
    text: prepared.body,
    sessions: live.map((s) => ({ name: s.name, folder: s.cwd, lastActiveAt: lastActivity(s) })),
    folders: folders.map((p) => ({ name: labels.get(p) ?? basename(p), path: p })),
  })
  if (hit === null) return false
  if (hit.kind === 'forward') {
    const s = live.find((x) => x.name === hit.session)
    if (!s) return false
    router.audit.event({ event: 'route', decision: 'forward', source: 'match', session: s.name, reason: hit.reason })
    await forwardPlain(router, s, m, prepared)
    return true
  }
  const dir = hit.folder
  const name = basename(dir)
  if ((hit.start && router.routerAutoStart === 'auto') || startNow) {
    const block = await autoStartBlock(router)
    if (block === null) {
      router.audit.event({ event: 'route', decision: 'start', source: 'match', folder: name, reason: startNow ? 'no live session' : hit.reason })
      await startRouted(router, dir, m, prepared)
      return true
    }
    router.audit.event({ event: 'route', decision: 'confirm', source: 'match', folder: name, reason: block })
    await askStart(router, dir, m, prepared, alive, { source: 'match', reason: hit.reason }, block)
    return true
  }
  router.audit.event({ event: 'route', decision: 'confirm', source: 'match', folder: name, reason: hit.reason })
  await askStart(router, dir, m, prepared, alive, { source: 'match', reason: hit.reason })
  return true
}

// Why an auto-start may not happen now: the quota gate first (a refusal, or an unknown quota, gives its reason), then the
// one-per-5-minutes cap. Null when the auto-start may go ahead.
async function autoStartBlock(router: Router): Promise<string | null> {
  const quota = await quotaBlock(router, autoStartProfile(router))
  if (quota !== null) return quota
  if (!autoStartAllowed(router.lastAutoStartAt, router.clock.now())) return 'one auto-start every 5 minutes'
  return null
}

// The quota gate alone (an explicit folder, such as a topic, has no 5-minute cap): the refusal reason, or null.
// `profile` is the profile that will actually start (after any claude fallback), not necessarily the configured default.
export async function quotaBlock(router: Router, profile: string): Promise<string | null> {
  // The gate is for a start on the claude quota: a profile with quota none starts without it.
  if (router.profiles.profiles.get(profile)?.quota !== 'claude') return null
  const refusal = await router.quotaRefusal({ retry: true }).catch(() => 'the quota is not known')
  if (refusal !== null) return refusal || 'the quota refused'
  return null
}

// The route addon (the local model) asked for a plain message. It only preselects: a session gets "Send to", a folder gets
// "Start", both with buttons. True when it preselected one; false when there is no addon, no usable answer, or no target.
async function routeViaModel(router: Router, live: Session[], alive: Session[], m: Inbound, prepared: Prepared, startNow: boolean): Promise<boolean> {
  if (!router.addons?.route) return false
  const folders = await pickerFolders(router)
  const labels = folderLabels(folders)
  const payload: RoutePayload = {
    text: prepared.body,
    sessions: live.map((s) => ({ name: s.name, folder: s.cwd, lastActiveAt: lastActivity(s) })),
    folders: folders.map((p) => ({ name: labels.get(p) ?? basename(p), path: p })),
  }
  const answer = await router.addons.route(payload).catch(() => null)
  if (!answer) {
    router.audit.event({ event: 'route', decision: 'none', source: 'model', reason: 'no usable answer' })
    return false
  }
  const t = answer.target
  if (t === null) {
    router.audit.event({ event: 'route', decision: 'none', source: 'model', reason: answer.reason, confidence: answer.confidence })
    return false
  }
  const via = { source: 'model' as const, reason: answer.reason, confidence: answer.confidence }
  if (t.kind === 'session') {
    const s = live.find((x) => x.name === t.name)
    if (!s) {
      router.audit.event({ event: 'route', decision: 'none', source: 'model', reason: 'not a live session', confidence: answer.confidence })
      return false
    }
    router.audit.event({ event: 'route', decision: 'confirm', source: 'model', session: s.name, reason: answer.reason, confidence: answer.confidence })
    await askSend(router, s, m, prepared, alive, via)
    return true
  }
  if (!folders.includes(t.folder)) {
    router.audit.event({ event: 'route', decision: 'none', source: 'model', reason: 'not a trusted folder', confidence: answer.confidence })
    return false
  }
  if (startNow) {
    const block = await autoStartBlock(router)
    if (block === null) {
      router.audit.event({ event: 'route', decision: 'start', source: 'model', folder: basename(t.folder), reason: 'no live session', confidence: answer.confidence })
      await startRouted(router, t.folder, m, prepared)
      return true
    }
    router.audit.event({ event: 'route', decision: 'confirm', source: 'model', folder: basename(t.folder), reason: block, confidence: answer.confidence })
    await askStart(router, t.folder, m, prepared, alive, via, block)
    return true
  }
  router.audit.event({ event: 'route', decision: 'confirm', source: 'model', folder: basename(t.folder), reason: answer.reason, confidence: answer.confidence })
  await askStart(router, t.folder, m, prepared, alive, via)
  return true
}

// "Send to <session>?" [Yes] [Other…], as a reply to the message.
async function askSend(router: Router, s: Session, m: Inbound, prepared: Prepared, alive: Session[], via: RoutePending['via']): Promise<void> {
  const id = newRouteId()
  const text = `Send to ${labelOf(s)}?`
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows: sendRows(id) })
    .catch((e) => {
      router.logger.log(`send confirm failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return
  putRoutePending(router, id, {
    m, prepared, mode: 'confirm', messageId, text, candidates: alive, pick: s, folders: [], folder: null, via, createdAt: router.clock.now(),
  })
}

// "Start <folder>?" [Full] [👁 Read-only] [Other…], as a reply to the message. `notice` says why it was not started by itself.
async function askStart(
  router: Router,
  dir: string,
  m: Inbound,
  prepared: Prepared,
  alive: Session[],
  via: RoutePending['via'],
  notice?: string,
): Promise<void> {
  const id = newRouteId()
  const text = `Start ${await folderLabel(router, dir)}?${notice ? ` (not started by itself: ${notice})` : ''}`
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows: startRows(id, availableProfiles(router).length > 1) })
    .catch((e) => {
      router.logger.log(`start confirm failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return
  putRoutePending(router, id, {
    m, prepared, mode: 'confirm', messageId, text, candidates: alive, folders: [], folder: dir, via, createdAt: router.clock.now(),
  })
}

// A new full session in `dir` started by the router with the message as its first prompt (auto mode, a name that leads
// the message). This is the one start message (spawnFor is told not to send its own): it carries "wrong one?", which
// offers Stop it and the folder picker.
async function startRouted(router: Router, dir: string, m: Inbound, prepared: Prepared): Promise<void> {
  const project = basename(dir)
  const profileName = autoStartProfile(router)
  const profile = router.profiles.profiles.get(profileName)
  const model = profile && profile.engine === 'claude' ? startingProfile(router, profile).model : null
  const text = startingText(tmuxNameFor(project), project, model, profile ?? null)
  const id = newRouteId()
  router.lastAutoStartAt = router.clock.now()
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows: wrongOneRows(id) })
    .catch((e) => {
      router.logger.log(`start reply failed: ${errMsg(e)}`)
      return null
    })
  if (messageId !== null) {
    putRoutePending(router, id, {
      m, prepared, mode: 'started', messageId, text, candidates: [], folders: [], folder: dir, createdAt: router.clock.now(),
    })
  }
  const tmuxName = await spawnFor(router, project, dir, m, prepared.body, prepared, { profile: profileName }, { announce: false })
  const p = router.routePending.get(id)
  if (tmuxName !== null && p) p.tmuxName = tmuxName
  if (p) syncRoute(router, id, p)
  // The name was taken (a -2 suffix), so the start message names the instance that really runs. Its buttons stay.
  if (tmuxName !== null && p && tmuxName !== tmuxNameFor(project)) {
    p.text = startingText(tmuxName, project, model, profile ?? null)
    await router.chat.editRows(p.messageId, p.text, wrongOneRows(id)).catch(() => {})
    syncRoute(router, id, p)
  }
}


// The "wrong one?" button under a start or a delivery confirmation.
function wrongOneRows(id: string): Rows {
  return [[{ text: '↩ wrong one?', data: `rt:w:${id}` }]]
}

// Delivers to the one active session and offers "wrong one?" on the confirmation.
export async function forwardPlain(router: Router, s: Session, m: Inbound, prepared: Prepared): Promise<void> {
  if (!(await send(router, s, m, prepared))) return
  const id = newRouteId()
  const text = `→ [${labelOf(s)}]`
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows: [[{ text: '↩ wrong one?', data: `rt:w:${id}` }]] })
    .catch((e) => {
      router.logger.log(`route reply failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return
  recordMsg(router, s, messageId, null)
  putRoutePending(router, id, {
    m, prepared, mode: 'delivered', messageId, text, candidates: [], from: s, folders: [], folder: null, createdAt: router.clock.now(),
  })
}

// The buttons for a plain message: the open sessions (most recently active first), New…, quick, read, web. With no live
// session: New… and the modes only.
// `more` are rows added under the buttons (the Drop of a kept message, handlers/late.ts). Returns the pending id and the
// message with the buttons, or null when it could not be sent.
export async function askWhichWith(router: Router, sessions: Session[], m: Inbound, prepared: Prepared, more: Rows = []): Promise<{ id: string; messageId: MessageId; text: string } | null> {
  const ordered = askOrder(sessions)
  // The message waits for the owner's tap: an open session, or New… when there is none.
  settle(router, m, 'queued', { reason: WAIT_CHOICE })
  const id = newRouteId()
  const text = ordered.length > 0 ? ASK_TEXT : NO_SESSION_TEXT
  const rows = [...(ordered.length > 0 ? routeRows(id, ordered) : idleRows(id)), ...more]
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows })
    .catch((e) => {
      router.logger.log(`ask reply failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return null
  putRoutePending(router, id, {
    m, prepared, mode: 'ask', messageId, text, candidates: ordered, folders: [], folder: null, createdAt: router.clock.now(), ...(more.length > 0 ? { more } : {}),
  })
  return { id, messageId, text }
}

export async function askWhich(router: Router, sessions: Session[], m: Inbound, prepared: Prepared): Promise<void> {
  await askWhichWith(router, sessions, m, prepared)
}

// `new <project>:` (or `new:` alone). A named project goes straight to [Read-only] [Full]; no name opens the folder picker.
// The text after the prefix is the new session's first message.
export async function startNewFromPrefix(router: Router, name: string | undefined, body: string, m: Inbound, prepared?: Prepared): Promise<void> {
  // "new <project> @profile:" starts that folder with the named profile, at once (no buttons).
  const found = name === undefined ? null : /^(.*?)\s+@([^\s@]+)$/.exec(name)
  // An unknown word is plain text (the project name) unless the config has profiles of its own, then it is refused.
  const mention = found && PROFILE_NAME_RE.test(found[2].toLowerCase()) ? found : null
  if (mention && (profileByWord(router.profiles, mention[2]) !== null || hasUserProfiles(router.profiles))) {
    return startProfileFromPrefix(router, mention[2], mention[1], body, m, prepared)
  }
  const ready: Prepared | null = prepared ? { body, meta: prepared.meta } : await prepare(router, m, body)
  if (!ready) return
  const target = inboundTarget(router, m)
  if (name === undefined) {
    const folders = await pickerFolders(router)
    if (folders.length === 0) return say(router, 'No trusted folder to start in. Run claude there once at the desk to trust it.', m.messageId, target)
    return askFolder(router, m, ready, folders)
  }
  const r = resolveProject(name, startableDirs(router))
  if (r.status === 'none') return say(router, noFolderText(name, startableDirs(router)), m.messageId, target)
  if (r.status === 'ambiguous') return say(router, r.error, m.messageId, target)
  return askLaunch(router, m, ready, r.dir)
}

// `<word> <name>:` for a profile word (`oc <name>:` is the word "opencode"; `new oc <name>:` too): a new session of that
// profile in the named trusted folder, in full, at once (no question), with the text as its first message. Plan mode is in
// the new-prefix question's opencode plan button.
export async function startProfileFromPrefix(router: Router, word: string, name: string, body: string, m: Inbound, prepared?: Prepared): Promise<void> {
  const target = inboundTarget(router, m)
  const profile = profileByWord(router.profiles, word)
  if (!profile) return say(router, `No profile named ${word}. /profiles lists them.`, m.messageId, target)
  if (!router.hasAgent(profile.engine)) {
    return say(router, profile.engine === 'opencode' ? OC_UNAVAILABLE_TEXT : `${profile.engine} is not available here.`, m.messageId, target)
  }
  const ready: Prepared | null = prepared ? { body, meta: prepared.meta } : await prepare(router, m, body)
  if (!ready) return
  const r = resolveProject(name, startableDirs(router))
  if (r.status === 'none') return say(router, noFolderText(name, startableDirs(router)), m.messageId, target)
  if (r.status === 'ambiguous') return say(router, r.error, m.messageId, target)
  await spawnFor(router, basename(r.dir), r.dir, m, ready.body, ready, { profile: profile.name })
}

// The folder picker (page 0), as a new message replying to `m`.
async function askFolder(router: Router, m: Inbound, prepared: Prepared, folders: string[]): Promise<void> {
  const id = newRouteId()
  const pg = folderPage(folders.length, 0)
  const text = pickerText(0, pg.pages)
  const rows = pickerRows(id, folders, 0, folderLabels(folders), false)
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows })
    .catch((e) => {
      router.logger.log(`folder picker failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return
  putRoutePending(router, id, { m, prepared, mode: 'folder', messageId, text, candidates: [], folders, folder: null, createdAt: router.clock.now(), page: 0 })
}

// [Read-only] [Full] for one folder, as a new message replying to `m` (the `new <name>:` prefix).
async function askLaunch(router: Router, m: Inbound, prepared: Prepared, dir: string): Promise<void> {
  const id = newRouteId()
  const text = launchText(dir)
  const def = autoStartProfile(router)
  const label = def === 'claude' ? 'Claude' : def
  const messageId = await router.chat
    .sendText(text, { replyTo: m.messageId, ...inboundTarget(router, m), rows: launchRows(id, label, availableProfiles(router).length > 1) })
    .catch((e) => {
      router.logger.log(`launch prompt failed: ${errMsg(e)}`)
      return null
    })
  if (messageId === null) return
  putRoutePending(router, id, { m, prepared, mode: 'launch', messageId, text, candidates: [], folders: [], folder: dir, createdAt: router.clock.now() })
}

export const FOLDER_TEXT = 'Start a session in which folder?'
function launchText(dir: string): string {
  return `Start ${basename(dir)}: read-only or full?`
}

export function putRoutePending(router: Router, id: string, p: RoutePending): void {
  router.routePending.put(id, p)
  // Config `buttons` "durable": the entry is also a row, with its sessions as refs (never a live Session).
  if (!router.buttonRows) return
  const to = inboundTarget(router, p.m)
  const inboxId = router.intake?.rowOf(p.m.intakeKeys ?? []) ?? null
  p.rowId = inboxId
  const stored = storedRoute(id, p, inboxId)
  keepShown(router, 'route', id, stored.v, stored.shown, ROUTE_PENDING_TTL_MS, ROUTE_PENDING_CAP, { to, messageId: p.messageId, dm: to.dm === true, inboxId })
  // The store redacts the strings it writes. Read back once: when the kept message or its body is not what was given, the
  // entry says so, and a later run does not take that copy for the owner's message (liveRoute).
  const rows = rowsOf(router, 'route')
  const kept = rows?.get(id)
  if (!rows || !kept) return
  const was = kept.v as StoredRoute
  if (sameData(was.m, stored.v.m) && sameData(was.prepared, stored.v.prepared)) return
  p.altered = true
  rows.update(id, { ...kept, v: { ...was, altered: true } })
}

const sameData = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

// Said on a tap whose entry holds only a redacted copy of the message.
const ALTERED_TEXT = 'Send it again.'

// A route entry as it is kept: plain data. `inboxId` is the row of its message, when it has one.
type StoredRoute = Omit<RoutePending, 'candidates' | 'from' | 'pick' | 'rowId' | 'fromRow'> & { candidates: SessionRef[]; from?: SessionRef; pick?: SessionRef; inboxId: number | null }

// The entry as plain data, and its session buttons as shown (the label a cut-off tap is named by).
function storedRoute(id: string, p: RoutePending, row: number | null = null): { v: StoredRoute; shown: ShownButton[] } {
  const { candidates, from, pick, m, rowId, fromRow: _fromRow, ...rest } = p
  const inboxId = row ?? rowId ?? null
  const { intakeKeys: _keys, ...message } = m
  const v: StoredRoute = {
    ...rest, m: message, candidates: candidates.map(sessionRef), ...(from ? { from: sessionRef(from) } : {}), ...(pick ? { pick: sessionRef(pick) } : {}), inboxId,
  }
  const shown: ShownButton[] = [
    ...candidates.map((c, i) => ({ label: labelOf(c), data: `rt:s:${id}:${i}` })),
    ...(pick ? [{ label: `Send to ${labelOf(pick)}`, data: `rt:y:${id}` }] : []),
    { label: '↩ wrong one?', data: `rt:w:${id}` },
    { label: 'Stop it', data: `rt:k:${id}` },
  ]
  return { v, shown }
}

// Writes the entry as it is now to its row (after a change that is not a tap).
function syncRoute(router: Router, id: string, p: RoutePending): void {
  const rows = rowsOf(router, 'route')
  if (!rows) return
  const old = rows.get(id)
  if (!old) return
  const stored = storedRoute(id, p, (old.v as StoredRoute).inboxId ?? null)
  rows.update(id, { ...old, v: stored.v, shown: stored.shown })
}

// The session a ref names, when it is connected now with the rights the ref has. Null: it is gone.
function refSession(router: Router, ref: SessionRef): Session | null {
  const s = findSession(router, ref)
  return s && rightsFit(s, ref) ? s : null
}

// A kept entry as the handlers use it: its refs matched with the sessions of this run. `gone` names the refs that match
// no session any more.
function liveRoute(router: Router, v: StoredRoute): { p: RoutePending; gone: SessionRef[]; pickGone: boolean; unsendable: boolean } {
  const gone: SessionRef[] = []
  const find = (ref: SessionRef): Session | null => {
    const s = refSession(router, ref)
    if (!s) gone.push(ref)
    return s
  }
  const { candidates, from, pick, inboxId, ...rest } = v
  const live = candidates.map(find).filter((x): x is Session => x !== null)
  const before = gone.length
  const f = from ? find(from) : null
  const k = pick ? find(pick) : null
  // The message belongs to its row again while that row is open: what a tap does with it (a hand-over, a start, a mode) is
  // then noted on the row as it is for a tap of the same run, and the row cannot be left behind for a second delivery.
  const row = inboxId !== null ? router.buttonRows?.get(inboxId) ?? null : null
  const open = row && row.settledAt === null ? row : null
  // The copy in the entry is the message only when the store changed nothing in it. Else the message and what a session
  // gets of it are those of the message's own open row, as for any message that goes on after a restart; without such a
  // row, or when it has no prepared text, there is nothing to send (`unsendable`).
  const own = rest.altered === true && open && !('pressId' in open.payload) && usable(open.prepared) ? { m: open.payload, prepared: open.prepared } : null
  const m: Inbound = { ...(own ? own.m : rest.m), ...(open ? { intakeKeys: [open.intakeKey] } : {}) }
  if (m.intakeKeys) openInbound(m)
  const p: RoutePending = { ...rest, m, ...(own ? { prepared: own.prepared } : {}), candidates: live, ...(f ? { from: f } : {}), ...(k ? { pick: k } : {}), rowId: inboxId, fromRow: true }
  return { p, gone, pickGone: gone.length > before, unsendable: rest.altered === true && own === null }
}

function usable(p: InboxRow['prepared']): p is NonNullable<InboxRow['prepared']> {
  return p !== null && typeof p.body === 'string' && p.body !== '' && typeof p.meta === 'object' && p.meta !== null
}

// Ends a pending route. A delivered or started message just loses its button; a moved one keeps its target; the rest say so.
export function expireRoute(router: Router, id: string, p: RoutePending): void {
  router.routePending.delete(id)
  dropShown(router, 'route', id)
  endChoiceRow(router, p.rowId ?? router.intake?.rowOf(p.m.intakeKeys ?? []) ?? null)
  const keep = p.mode === 'delivered' || p.mode === 'started'
  const text = keep ? p.text : p.mode === 'moving' && p.from ? `→ [${labelOf(p.from)}]` : `${p.text}\n\n⌛ expired, resend`
  router.chat.editRows(p.messageId, text, []).catch(() => {})
}

// The question about a message is over and nobody answered it: a row that still waits for that choice ends, so it does not
// wait for good (and /pending does not list it). A row the owner was asked about again (Send now / Drop after a restart)
// keeps waiting for that answer.
function endChoiceRow(router: Router, rowId: number | null): void {
  const messages = router.intake?.messages
  if (!messages || rowId === null) return
  try {
    const row = messages.get(rowId)
    if (!row || row.state !== 'waiting' || row.reason !== 'needs-choice' || row.askedAt !== null) return
    messages.apply(rowId, { event: { t: 'drop' }, set: { outcome: 'the question expired' } }, router.clock.now())
  } catch (e) {
    router.logger.log(`expired question not ended in the message store: ${errMsg(e)}`)
  }
}

// Config `buttons` "durable": the route keyboards of an earlier run that nobody tapped are not in router.routePending, so
// the sweep of that map never sees them. Past their expiry they get the same end: the edit, the button row, the message row.
export function sweepRouteRows(router: Router): void {
  const messages = router.buttonRows
  if (!messages) return
  const now = router.clock.now()
  let live: ButtonRow[]
  try {
    live = messages.liveButtons('route')
  } catch (e) {
    router.logger.log(`route buttons not read: ${errMsg(e)}`)
    return
  }
  for (const b of live) {
    if (b.expiresAt > now || router.routePending.get(b.ref) !== undefined) continue
    try {
      messages.voidButton(b.id, now)
    } catch (e) {
      router.logger.log(`expired route button not ended: ${errMsg(e)}`)
      continue
    }
    const v = (b.payload as { v?: Partial<StoredRoute> } | null)?.v
    endChoiceRow(router, typeof v?.inboxId === 'number' ? v.inboxId : b.inboxId)
    if (b.messageId === null || typeof v?.text !== 'string') continue
    const keep = v.mode === 'delivered' || v.mode === 'started'
    const text = keep ? v.text : v.mode === 'moving' && v.from ? `→ [${v.from.name}]` : `${v.text}\n\n⌛ expired, resend`
    router.chat.editRows(b.messageId, text, []).catch(() => {})
  }
}

// The taps that deliver, start or stop something: with `buttons` "durable" each is a claim.
const FINAL_TAPS: ReadonlySet<RouteCallback['kind']> = new Set<RouteCallback['kind']>(['y', 'k', 's', 'f', 'r', 'm', 'l'])

export async function onRouteCallback(router: Router, cb: ButtonPress, r: RouteCallback): Promise<void> {
  const answer: Answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  // A crash notice's [Resume] keeps its entry in the resume list, not in routePending.
  if (r.kind === 'u') return onCrashResume(router, cb, r.pendingId)
  const id = r.pendingId
  const at = atTap<StoredRoute>(router, 'route', id)
  // `buttons` in memory: the map decides, as before.
  if (at.state === 'memory') return routeTap(router, r, answer)
  if (at.state === 'used') return answer(HANDLED_TEXT)
  if (at.state === 'gone') {
    router.routePending.delete(id)
    return answer('expired, resend')
  }
  // An entry of this run is the object the handlers change; its row follows it after every tap. An entry of an earlier run
  // is read from its row, once: the tap acts on what the keyboard showed.
  const messages = router.buttonRows
  if (router.routePending.get(id) === undefined) {
    const { p, gone, pickGone, unsendable } = liveRoute(router, at.v)
    // Only Stop it still works on such an entry: it sends nothing. Every other tap would lead to a delivery or a start of
    // the redacted copy.
    if (unsendable && r.kind !== 'k') {
      dropShown(router, 'route', id)
      void router.chat.editRows(p.messageId, p.mode === 'delivered' || p.mode === 'started' ? p.text : `${p.text}\n\n${ALTERED_TEXT}`, []).catch(() => {})
      return answer(ALTERED_TEXT)
    }
    if (gone.length > 0) return routeGone(router, id, p, gone, pickGone, at.v.inboxId, answer)
    router.routePending.put(id, p)
  }
  const p = router.routePending.get(id)
  if (!p || !messages) return answer('expired, resend')
  const final = FINAL_TAPS.has(r.kind)
  // An entry of an earlier run whose message has not gone anywhere yet: its row waits for this choice, and the router may
  // have asked about it again since the restart (Send now / Drop). A tap here and that question must not both act on it:
  // the tap counts only while the row still waits for the choice, and it ends that question.
  const sends = final && p.fromRow === true && (p.mode === 'ask' || p.mode === 'confirm' || p.mode === 'folder' || p.mode === 'launch')
  // Only a message that waited for this choice is over when it waits no more. The row of a folder picker, of a Full /
  // Read-only prompt or of a confirm never waited for it (it ended when the keyboard was drawn): there the claim of the
  // tap alone makes it run once.
  const found = sends && p.rowId !== null && p.rowId !== undefined ? messages.get(p.rowId) : null
  const row = found && found.state === 'waiting' && found.reason === 'needs-choice' ? found : null
  if (found && !row && choiceMade(messages, found.id)) {
    router.routePending.delete(id)
    dropShown(router, 'route', id)
    void router.chat.editRows(p.messageId, p.text, []).catch(() => {})
    return answer(HANDLED_TEXT)
  }
  if (row && r.kind === 's' && p.mode === 'ask') return pickFromRow(router, cb, id, p, r.idx, row, answer)
  let won = false
  try {
    won = !final || takeTap(router, 'route', id, cb)
  } catch (e) {
    router.logger.log(`route tap not taken: ${errMsg(e)}`)
  }
  if (!won) return answer(HANDLED_TEXT)
  if (row) endLateButtons(router, row.id)
  try {
    await routeTap(router, r, answer)
  } finally {
    const now = router.routePending.get(id)
    const rows = rowsOf(router, 'route')
    if (now) {
      const stored = storedRoute(id, now, at.v.inboxId)
      const next = { v: stored.v, shown: stored.shown, to: inboundTarget(router, now.m) }
      if (final) rows?.revive(id, next)
      else rows?.update(id, next)
      rows?.place(id, { messageId: now.messageId, dm: next.to.dm === true })
    } else if (final) rows?.finish(id, 'done')
    else rows?.drop(id)
  }
}

// A session of the keyboard is gone since it was drawn. Nothing is delivered: the tap says who is gone, and the keyboard is
// drawn again with the sessions that are still there (one whose only target is gone ends).
async function routeGone(router: Router, id: string, p: RoutePending, gone: SessionRef[], pickGone: boolean, inboxId: number | null, answer: Answer): Promise<void> {
  const names = gone.map((g) => g.name).join(', ')
  const rows = rowsOf(router, 'route')
  if (pickGone || (p.mode !== 'ask' && p.mode !== 'moving' && p.mode !== 'confirm')) {
    rows?.drop(id)
    void router.chat.editRows(p.messageId, `${p.text}\n\n${names} is gone. Send it again.`, []).catch(() => {})
    return answer(`${names} is gone.`)
  }
  const stored = storedRoute(id, p, inboxId)
  rows?.update(id, { v: stored.v, shown: stored.shown, to: inboundTarget(router, p.m) })
  const keyboard = p.mode === 'confirm' ? null : [...(p.candidates.length > 0 ? routeRows(id, p.candidates) : idleRows(id)), ...(p.more ?? [])]
  if (keyboard) await router.chat.editRows(p.messageId, p.text, keyboard).catch(() => {})
  return answer(`${names} is gone. Pick again.`)
}

// The pick of a session for a message of an earlier run that still waits for this choice. The claim and the move of the
// message's row are one write: the row gets the picked session as its target and is sent on, as by Send now. It then goes
// the way of a kept message (replay.ts), which hands it over once.
async function pickFromRow(router: Router, cb: ButtonPress, id: string, p: RoutePending, idx: number, row: InboxRow, answer: Answer): Promise<void> {
  const messages = router.buttonRows
  const target = p.candidates[idx]
  if (!messages || !target || !deliverable(router).includes(target)) {
    router.routePending.delete(id)
    return answer('That session is no longer running.')
  }
  const now = router.clock.now()
  let won = false
  try {
    won = takeTap(router, 'route', id, cb, (tx) => {
      tx.patch(row.id, { target: sessionRef(target) }, now)
      tx.apply(row.id, { event: { t: 'send-now' }, set: { askedAt: null } }, now)
    })
  } catch (e) {
    router.logger.log(`route pick not taken: ${errMsg(e)}`)
  }
  router.routePending.delete(id)
  if (!won) return answer(HANDLED_TEXT)
  endLateButtons(router, row.id)
  endTap(router, 'route', id, 'sent')
  void router.chat.editRows(p.messageId, `→ [${labelOf(target)}]`, []).catch(() => {})
  await answer()
  const fresh = messages.get(row.id)
  if (fresh) goOnLate(router, fresh)
}

// The Send now / Drop question the router asked about a message ends when a route button took the message.
function endLateButtons(router: Router, rowId: number): void {
  const messages = router.buttonRows
  if (!messages) return
  try {
    for (const b of messages.liveButtons('late')) {
      if (b.inboxId !== rowId) continue
      messages.voidButton(b.id, router.clock.now())
      if (b.messageId !== null) void router.chat.editKeyboard?.(b.messageId, [], { dm: b.dm }).catch(() => {})
    }
  } catch (e) {
    router.logger.log(`late buttons not ended: ${errMsg(e)}`)
  }
}

// What a tap does, on the entry in the map.
async function routeTap(router: Router, r: Exclude<RouteCallback, { kind: 'u' }>, answer: Answer): Promise<void> {
  const p = router.routePending.get(r.pendingId)
  if (!p) return answer('expired, resend')
  if (router.routePending.isExpired(p, router.clock.now())) {
    expireRoute(router, r.pendingId, p)
    return answer('expired, resend')
  }
  switch (r.kind) {
    case 'w':
      return offerMove(router, r.pendingId, p, answer)
    case 'n':
      return openFolders(router, r.pendingId, p, answer)
    case 'y':
      return confirmSend(router, r.pendingId, p, answer)
    case 'o':
      return otherChoice(router, r.pendingId, p, answer)
    case 'k':
      return stopStarted(router, r.pendingId, p, answer)
    case 'p':
      return turnPage(router, r.pendingId, p, r.page, answer)
    case 's':
      return pickSession(router, r.pendingId, p, r.idx, answer)
    case 'f':
    case 'r':
      return startFolder(router, r.pendingId, p, r.idx, r.kind === 'r', answer)
    case 'm':
      return runMode(router, r.pendingId, p, r.mode, answer)
    case 'q':
      return showProfiles(router, r.pendingId, p, answer)
    case 'l': {
      const name = resolveLaunchProfile(router, r.profile)
      if (name === null) return answer('That profile list is out of date. Start again.')
      return launch(router, r.pendingId, p, name, r.readOnly, answer)
    }
  }
}

// "wrong one?": on a delivered message, the same buttons for the other open sessions (and New… and the modes). On a
// started one, Stop it and the folder picker (the session it started stays until Stop it is tapped).
export async function offerMove(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if (p.mode === 'started') return openFolders(router, id, p, answer)
  if (p.mode !== 'delivered' || !p.from) return answer('Already routed.')
  const others = deliverable(router).filter((s) => s !== p.from)
  p.candidates = askOrder(others)
  p.mode = 'moving'
  p.text = `→ [${labelOf(p.from)}] — move to:`
  void router.chat.editRows(p.messageId, p.text, routeRows(id, p.candidates)).catch(() => {})
  return answer()
}

// Yes on a session confirm: the message goes to the session the name or the model chose.
export async function confirmSend(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if (p.mode !== 'confirm' || !p.pick) return answer('Already answered.')
  const s = p.pick
  if (!deliverable(router).includes(s)) return answer('That session is no longer running.')
  const taken = takeRow(router, p.m, s)
  if (taken === 'busy') return alreadyHandled(router, id, p, answer)
  if (!(await sendTaken(router, s, p, taken))) return answer('Not connected.')
  router.audit.event({
    event: 'route', decision: 'forward', source: p.via?.source ?? 'model', session: s.name, reason: 'confirmed', ...(p.via ? { confidence: p.via.confidence ?? -1 } : {}),
  })
  // The message now belongs to this session, and its "wrong one?" works as after a forward.
  p.mode = 'delivered'
  p.from = s
  p.pick = undefined
  p.text = `→ [${labelOf(s)}]`
  recordMsg(router, s, p.messageId, null)
  logRouteDecision(router, p.m, s)
  await router.chat.editRows(p.messageId, p.text, [[{ text: '↩ wrong one?', data: `rt:w:${id}` }]]).catch(() => {})
  return answer()
}

// Mode "keep": the row of the message a pick is for is taken in one write before anything is sent, so that the pick and the
// dispatcher (which hands a kept message to its session when that is back) never both deliver it.
//  'free':  there is no row to take (another mode, or the message has none): as before.
//  'taken': the row was waiting and is now on its way to `target`.
//  'busy':  the row is being handed over, or has gone on or ended another way: the pick must do nothing.
function takeRow(router: Router, m: Inbound, target: Session): 'free' | 'taken' | 'busy' {
  const intake = router.intake
  if (!intake?.keeps) return 'free'
  const id = intake.rowOf(m.intakeKeys ?? [])
  const row = id === null ? null : intake.messages.get(id)
  if (id === null || !row) return 'free'
  if (row.state !== 'waiting' || row.reason === null) return 'busy'
  const now = router.clock.now()
  const ref = sessionRef(target)
  try {
    if (row.reason === 'needs-choice') intake.messages.apply(id, { event: { t: 'routed', target: ref } }, now)
    else if (row.reason === 'not-connected' || row.reason === 'backend-down') intake.messages.apply(id, { event: { t: 'resume' }, set: { target: ref } }, now)
    else return 'busy'
  } catch (e) {
    router.logger.log(`route pick: the message was not taken: ${errMsg(e)}`)
    return 'busy'
  }
  return intake.messages.get(id)?.state === 'routed' ? 'taken' : 'busy'
}

// Sends a picked message. A taken row that the send left on its way (it threw, or it noted nothing) waits for the choice
// again: nothing is lost, and the buttons still work.
async function sendTaken(router: Router, s: Session, p: RoutePending, taken: 'free' | 'taken'): Promise<boolean> {
  let ok = false
  try {
    ok = await send(router, s, p.m, p.prepared)
  } finally {
    const intake = router.intake
    const id = taken === 'taken' && !ok && intake ? intake.rowOf(p.m.intakeKeys ?? []) : null
    if (intake && id !== null && intake.messages.get(id)?.state === 'routed') {
      try {
        intake.messages.wait(id, 'needs-choice', null, router.clock.now())
      } catch (e) {
        router.logger.log(`route pick: the message was not put back: ${errMsg(e)}`)
      }
    }
  }
  return ok
}

// The message of this keyboard went on another way: the buttons go, and the tap says so.
function alreadyHandled(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  router.routePending.delete(id)
  void router.chat.editRows(p.messageId, p.text, []).catch(() => {})
  return answer('Already handled.')
}

// Other… on a confirm: the buttons of the open sessions (a session confirm), or the folder picker (a folder confirm).
export async function otherChoice(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if (p.mode !== 'confirm') return answer('Already answered.')
  if (p.folder !== null) return openFolders(router, id, p, answer)
  const ordered = askOrder(p.candidates.filter((s) => deliverable(router).includes(s)))
  p.mode = 'ask'
  p.pick = undefined
  p.candidates = ordered
  p.text = ordered.length > 0 ? ASK_TEXT : NO_SESSION_TEXT
  const rows = ordered.length > 0 ? routeRows(id, ordered) : idleRows(id)
  await router.chat.editRows(p.messageId, p.text, rows).catch(() => {})
  return answer()
}

// Stop it on a started session: ends its tmux session (only that one), drops its start queue so nothing reports it as
// failed, and shows the folder picker without the button.
export async function stopStarted(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if (p.mode !== 'folder' || p.tmuxName === undefined || p.folder === null) return answer('Nothing to stop.')
  const tmuxName = p.tmuxName
  const folder = p.folder
  // The router ends these sessions itself, so their process dying is not a termination to report.
  for (const [key, name] of router.tmuxBySession) {
    if (name !== tmuxName) continue
    const s = router.registry.get(key)
    if (s) {
      s.pendingTg = null
      s.phoneTurn = false
      s.phoneQueued = false
      s.taskTurn = false
    }
  }
  const stopped = await router.stopSession(tmuxName).catch(() => false)
  const q = router.spawns.get(folder)
  if (q && q.tmuxName === tmuxName) {
    if (q.timer !== null) router.clock.clearTimer(q.timer)
    releaseQueueBackend(router, q)
    router.spawns.delete(folder)
  }
  p.tmuxName = undefined
  const labels = folderLabels(p.folders)
  await router.chat
    .editRows(p.messageId, pickerText(p.page ?? 0, folderPage(p.folders.length, p.page ?? 0).pages), pickerRows(id, p.folders, p.page ?? 0, labels, false))
    .catch(() => {})
  return answer(stopped ? 'Stopped.' : 'Could not stop it; it may have ended.')
}

// A tap on a session button: the message goes to that session.
export async function pickSession(router: Router, id: string, p: RoutePending, idx: number, answer: Answer): Promise<void> {
  if (p.mode === 'delivered') return answer('Tap ↩ wrong one? first.')
  if (p.mode !== 'ask' && p.mode !== 'moving') return answer('Already answered.')
  const target = p.candidates[idx]
  if (!target || !deliverable(router).includes(target)) return answer('That session is no longer running.')
  // A move sends a delivered message once more, on purpose. A first pick takes the message's row before it sends.
  const taken = p.mode === 'moving' ? 'free' : takeRow(router, p.m, target)
  if (taken === 'busy') return alreadyHandled(router, id, p, answer)
  if (!(await sendTaken(router, target, p, taken))) return answer('Not connected.')
  router.routePending.delete(id)
  const text = p.mode === 'moving' ? `→ [${labelOf(target)}] (moved)` : `→ [${labelOf(target)}]`
  recordMsg(router, target, p.messageId, null)
  logRouteDecision(router, p.m, target)
  void router.chat.editRows(p.messageId, text, []).catch(() => {})
  return answer()
}

// The text a mode gets. A forwarded message is quoted as data and marked untrusted (it never reaches a session as an
// instruction).
function modeText(p: RoutePending): string {
  return p.m.forwarded ? FORWARD_PREFIX + quoteData(p.prepared.body) : p.prepared.body
}

// quick, read or web: the text goes to the modes addon as "<mode>: <text>" (its prefix dispatch). No addon answers for
// that word: the notice says which addon it comes from (see unansweredNotice). The answer is a reply to the question.
export async function runMode(router: Router, id: string, p: RoutePending, mode: RouteMode, answer: Answer): Promise<void> {
  if (p.mode !== 'ask' && p.mode !== 'moving') return answer('Already answered.')
  const reply = await modeReply(router, mode, modeText(p), p.m.messageId)
  if (reply === null) {
    const n = unansweredNotice(router, mode)
    await say(router, n.text, p.m.messageId, inboundTarget(router, p.m), n.rows)
    return answer(n.text)
  }
  router.routePending.delete(id)
  void router.chat.editRows(p.messageId, `→ ${mode}`, []).catch(() => {})
  // '' = the addon took the question and sends its own answer.
  if (reply !== '') await say(router, reply, p.m.messageId, inboundTarget(router, p.m))
  return answer()
}

// A typed "quick:", "read:" or "web:" in General: the same as the buttons.
export async function runModeText(router: Router, mode: RouteMode, body: string, m: Inbound): Promise<void> {
  const reply = await modeReply(router, mode, body, m.messageId)
  if (reply === null) {
    const n = unansweredNotice(router, mode)
    return say(router, n.text, m.messageId, inboundTarget(router, m), n.rows)
  }
  // '' = the addon took the question and sends its own answer.
  if (reply !== '') return say(router, reply, m.messageId, inboundTarget(router, m))
}

// What to say when no addon answers a prefix word. "not installed" only when no installed addon declares it; when one
// does and it is off (or not running), the notice names it and offers its /addons entry.
export function unansweredNotice(router: Router, word: string): { text: string; rows?: Rows } {
  const d = router.addons?.declaring?.('prefix', word) ?? null
  if (!d) return { text: `"${word}" is not installed.` }
  const rows: Rows = [[{ text: `Open ${d.name} in /addons`, data: `ad:${d.name}:show` }]]
  if (!d.enabled) return { text: `"${word}" comes from the ${d.name} addon, which is off. Turn it on in /addons.`, rows }
  return { text: `"${word}" comes from the ${d.name} addon, which is not running (${d.status}). Check /addons.`, rows }
}

// The modes addon's answer to "<mode>: <text>", from the addon host's prefix dispatch; null when no addon takes the word.
export async function modeReply(router: Router, mode: RouteMode, text: string, messageId?: MessageId): Promise<string | null> {
  if (!router.addons) return null
  return router.addons.general(`${mode}: ${text}`, messageId).catch(() => null)
}

// New… (and Other… on a folder confirm): the folder picker, on the same message (page 0 of every trusted folder).
export async function openFolders(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if (p.mode !== 'ask' && p.mode !== 'moving' && p.mode !== 'started' && p.mode !== 'confirm') return answer('Already answered.')
  const folders = await pickerFolders(router)
  if (folders.length === 0) return answer('No trusted folder to start in.')
  p.mode = 'folder'
  p.folders = folders
  p.page = 0
  p.pick = undefined
  p.text = pickerText(0, folderPage(folders.length, 0).pages)
  await router.chat
    .editRows(p.messageId, p.text, pickerRows(id, folders, 0, folderLabels(folders), p.tmuxName !== undefined))
    .catch(() => {})
  return answer()
}

// ◀ and ▶ on the picker: the same message, another page.
export async function turnPage(router: Router, id: string, p: RoutePending, page: number, answer: Answer): Promise<void> {
  if (p.mode !== 'folder') return answer('Already answered.')
  const pg = folderPage(p.folders.length, page)
  p.page = pg.page
  p.text = pickerText(pg.page, pg.pages)
  await router.chat
    .editRows(p.messageId, p.text, pickerRows(id, p.folders, pg.page, folderLabels(p.folders), p.tmuxName !== undefined))
    .catch(() => {})
  return answer()
}

// ＋ (Full) or 👁 (read-only) on a picker row: starts the session now, with the message as its first prompt.
export async function startFolder(router: Router, id: string, p: RoutePending, idx: number, readOnly: boolean, answer: Answer): Promise<void> {
  if (p.mode !== 'folder') return answer('Already answered.')
  const dir = p.folders[idx]
  if (!dir) return answer('That folder is no longer listed.')
  router.routePending.delete(id)
  const project = basename(dir)
  void router.chat.editRows(p.messageId, `→ starting ${project} (${readOnly ? 'read-only' : 'full'})`, []).catch(() => {})
  await spawnFor(router, project, dir, p.m, p.prepared.body, p.prepared, { readOnly })
  return answer()
}

// [Claude] / [opencode] (with read-only or plan) of the `new <name>:` prefix, or of a folder confirm: starts the session in
// the chosen folder with the chosen harness.
// The profile a launch button means: the default (autoStartProfile), a position in the profile list, or a name.
// Null when the position is past the list.
export function resolveLaunchProfile(router: Router, choice: LaunchProfile): string | null {
  if (choice.kind === 'default') return autoStartProfile(router)
  if (choice.kind === 'name') return choice.name
  return availableProfiles(router)[choice.idx] ?? null
}

// Profile…: the message becomes the profile list (one row per available profile).
export async function showProfiles(router: Router, id: string, p: RoutePending, answer: Answer): Promise<void> {
  if ((p.mode !== 'launch' && p.mode !== 'confirm') || !p.folder) return answer('Nothing to start.')
  await router.chat.editRows(p.messageId, p.text, profileRows(id, availableProfiles(router))).catch(() => {})
  return answer()
}

export async function launch(router: Router, id: string, p: RoutePending, profileName: string, readOnly: boolean, answer: Answer): Promise<void> {
  if ((p.mode !== 'launch' && p.mode !== 'confirm') || !p.folder) return answer('Nothing to start.')
  const profile = router.profiles.profiles.get(profileName)
  if (!profile || !router.hasAgent(profile.engine)) return answer(`${profileName} is not available here.`)
  router.routePending.delete(id)
  const dir = p.folder
  const project = basename(dir)
  if (p.mode === 'confirm') {
    router.audit.event({ event: 'route', decision: 'start', source: p.via?.source ?? 'model', folder: project, reason: 'confirmed' })
  }
  const mode = readOnly ? 'read-only' : 'full'
  const how = profileName === 'claude' ? mode : `${profileName}, ${mode}`
  await router.chat.editRows(p.messageId, `→ starting ${project} (${how})`, []).catch(() => {})
  await spawnFor(router, project, dir, p.m, p.prepared.body, p.prepared, { profile: profileName, readOnly })
  return answer()
}
