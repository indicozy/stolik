// Router inbound-to-session delivery: media download and transcription, the send to a live session, the startable folders.
import { existsSync, lstatSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chatLogRoot, currentTgConfig } from '../config.ts'
import { chatInternalOf, findInLog, parseMessageRef } from '../cli/chat.ts'
import type { Inbound } from '../brain/chat-types.ts'
import { ringNum } from '../adapters/chat/telegram.ts'
import { hasDbNumber, idFileStem } from '../adapters/store-ids.ts'
import { inboxDir, voiceInboxPath } from './handlers/notes.ts'
import type { VoiceEcho } from './voice-echo.ts'
import { sendVoiceEcho, transcribeVoice } from './voice.ts'
import { emit, errMsg } from './log.ts'
import type { StoredFile } from '../brain/messages-types.ts'
import { crashPoint } from './crashpoint.ts'
import { canReceiveNow, mustWaitInOrder } from './dispatch.ts'
import { WAIT_DOWNLOAD, WAIT_HELD, WAIT_NOT_CONNECTED, WAIT_TRANSCRIPTION } from './intake.ts'
import { keepFailed } from './keep.ts'
import { askOwner } from './handlers/late.ts'
import { flowOf, noteProblem, sessionRef, settle, settleNotDelivered } from './outcome.ts'
import { SESSION_BACKEND, say, sayMustSee, traceInbound } from './send.ts'
import { inboundTarget, sendTarget } from './topics.ts'
import { MAX_INBOUND_BYTES, notConnected, metaSafe, type Prepared } from './shared.ts'
import { FORWARD_PREFIX, markInbound, sanitizeFileName, pushHistory, turnBusy, type Session } from './state.ts'
import type { Router } from './core.ts'
import { advance, track } from './reactions.ts'
import type { MessageId } from '../brain/chat-types.ts'
import { contextStamp } from '../brain/msgmap.ts'
import { chatId, labelOf } from '../brain/sessions.ts'

// The message id in the channel protocol meta: Telegram's own number ("tg:123" gives "123"), and the old negative number
// for an e2e id (ringNum in the Telegram adapter). An id of another platform has no number: the id string itself.
export function wireNum(id: MessageId): string {
  return hasDbNumber(id) ? String(ringNum(id)) : id
}

// The part of an inbox or attachment file name that names the message: the wire number, or the id made file-safe.
export function fileStem(id: MessageId): string {
  return hasDbNumber(id) ? String(ringNum(id)) : idFileStem(id)
}

// Startable folders: the folders the agent trusts that still exist as real directories (/to uses them).
export function startableDirs(router: Router): string[] {
  return router.agent.trustedFolders().filter((p) => router.platform.isDirectory(p) && router.platform.realpath(p) === p)
}

export function deliverable(router: Router): Session[] {
  return router.registry.list().filter((s) => s.hasChannel && router.agentFor(s.key).isConnected(s.key))
}

// Body and meta for the session. Media is downloaded here. Null means the user was already told why not.
export async function prepare(router: Router, m: Inbound, routed: string): Promise<Prepared | null> {
  const meta: Record<string, string> = { message_id: wireNum(m.messageId), user: metaSafe(m.from), chat_app: router.chatApp }
  // The message the user replied to: read it with `stolik chat get` (plugin/skills/stolik-chat).
  if (m.replyToId !== null) meta.reply_to = wireNum(m.replyToId)
  // Identity (plan 0e decision 6): the owner's id string as the port gives it, set only when the sender is the paired
  // owner (the brain has checked it already; this is the same test, kept here so the meta never trusts a name).
  // `user` is then the chat.ownerAlias when set, else the platform name as before. A forwarded message is someone else's
  // text, and a message the router makes for an addon (origin 'addon') is not the owner's: neither gets the owner's id.
  if (m.origin !== 'addon' && !m.forwarded && m.fromId !== '' && m.fromId === router.ownerId) {
    meta.user_id = m.fromId
    if (router.ownerAlias !== null) meta.user = metaSafe(router.ownerAlias)
  }
  if (m.forwarded) meta.forwarded = 'true'
  const body = m.kind === 'text' ? routed : await mediaBody(router, m, routed, meta)
  if (body === null) return null
  router.intake?.notePrepared(m.intakeKeys ?? [], { body, meta })
  crashPoint('prepare:after-commit')
  return { body, meta }
}

// Where an incoming file is downloaded. With a chat log: a reserved file in its attachments folder (the path relative to
// the log root is kept for the log line). Without one: the Telegram inbox, as before.
function incomingFile(router: Router, m: Inbound, name: string): { dest: string; rel: string | null } {
  if (!router.chatLog) return { dest: join(inboxDir(router, m), `${fileStem(m.messageId)}_${name}`), rel: null }
  const att = router.chatLog.attachmentPath(name, router.clock.now())
  if (!att) throw new Error('attachment folder is not writable')
  return { dest: att.path, rel: att.rel }
}

// Keep the inbox (voice downloads and the Telegram copies of files) for this long; pruneInbox runs at start and then
// every INBOX_PRUNE_EVERY_MS.
export const INBOX_KEEP_MS = 7 * 24 * 60 * 60_000
export const INBOX_PRUNE_EVERY_MS = 6 * 60 * 60_000

// Deletes the files under `dir` whose mtime is older than maxAgeMs, then the directories left empty that are older
// than that too. `dir` itself stays. Returns how many files and directories were removed. Symlinks are removed as links.
// `keep` holds the paths that stay whatever their age: the files an open message still needs (mode "keep").
export function pruneInbox(dir: string, nowMs: number, maxAgeMs: number, keep: ReadonlySet<string> = new Set()): number {
  const cutoff = nowMs - maxAgeMs
  let removed = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    const p = join(dir, name)
    const st = lstatSync(p)
    const old = st.mtimeMs < cutoff
    if (st.isDirectory()) {
      removed += pruneInbox(p, nowMs, maxAgeMs, keep)
      if (old && readdirSync(p).length === 0) {
        rmdirSync(p)
        removed++
      }
    } else if (old && !keep.has(p)) {
      unlinkSync(p)
      removed++
    }
  }
  return removed
}

// The files the open messages name (mode "keep": the audio of a failed transcription waits for Retry).
function neededFiles(router: Router): Set<string> {
  const intake = router.intake
  if (!intake?.keeps) return new Set()
  return new Set(intake.messages.open().flatMap((r) => r.files.map((f) => f.path)))
}

// Mode "keep": the audio of this voice note is on disk from an earlier try, and its row names it.
function audioKept(router: Router, m: Inbound, dest: string): boolean {
  const intake = router.intake
  if (!intake?.keeps) return false
  const id = intake.rowOf(m.intakeKeys ?? [])
  const row = id === null ? null : intake.messages.get(id)
  return row !== null && row.files.some((f) => f.path === dest) && existsSync(dest)
}

const inboxPruneStarted = new WeakSet<Router>()

// Starts the inbox pruning for this router: once now, then every INBOX_PRUNE_EVERY_MS (unref'd). Only the first call
// per router does anything. Failures are logged, never thrown.
export function startInboxPrune(router: Router): void {
  if (inboxPruneStarted.has(router)) return
  inboxPruneStarted.add(router)
  const root = router.store.inboxPath('')
  const run = (): void => {
    try {
      pruneInbox(root, router.clock.now(), INBOX_KEEP_MS, neededFiles(router))
    } catch (e) {
      router.logger.log(`inbox prune failed: ${errMsg(e)}`)
    }
  }
  run()
  setInterval(run, INBOX_PRUNE_EVERY_MS).unref()
}

// Downloads one message file. It has its name only when it is complete: a download that fails, or is cut off by the end of
// the router, never looks like a file.
async function download(router: Router, fileRef: string | undefined, dest: string): Promise<void> {
  const part = `${dest}.part`
  try {
    await router.chat.download(fileRef ?? '', part, MAX_INBOUND_BYTES)
    crashPoint('prepare:download-mid')
    renameSync(part, dest)
    crashPoint('prepare:after-download')
  } catch (e) {
    rmSync(part, { force: true })
    rmSync(dest, { force: true })
    throw e
  }
}

// A download that failed: a warning line, and the message ends as failed when it is not delivered.
async function failedDownload(router: Router, m: Inbound, e: unknown): Promise<void> {
  emit('warn', 'download', `download failed: ${errMsg(e)}`)
  noteProblem(m, 'download failed')
  await sayMustSee(router, `download failed: ${errMsg(e)}`, m.messageId, inboundTarget(router, m))
}

// An album (several files sent as one message): every file is downloaded; the body names them all.
async function albumBody(router: Router, m: Inbound, routed: string, meta: Record<string, string>): Promise<string | null> {
  const paths: string[] = []
  const files: StoredFile[] = []
  const keeps = router.intake?.keeps === true
  const errors: unknown[] = []
  for (const item of m.album ?? []) {
    if (item.fileSize !== undefined && item.fileSize > MAX_INBOUND_BYTES) {
      await say(router, 'A file of the album is over the 20 MB Bot API limit; it was not delivered.', m.messageId, inboundTarget(router, m))
      continue
    }
    const name = sanitizeFileName(item.fileName ?? (item.kind === 'photo' ? 'photo.jpg' : `${item.kind}.bin`))
    try {
      const f = incomingFile(router, { ...m, messageId: item.messageId }, name)
      await download(router, item.fileRef, f.dest)
      traceInbound(router, m.messageId, { attachments: f.rel ? [f.rel] : [] })
      paths.push(f.dest)
      files.push({ path: f.dest, rel: f.rel, name, kind: item.kind })
    } catch (e) {
      // Mode "keep": what is said waits for the end, since an album with no file through is kept, not failed.
      if (keeps) errors.push(e)
      else await failedDownload(router, m, e)
    }
  }
  if (paths.length === 0 && errors.length > 0 && (await keepFailed(router, m, WAIT_DOWNLOAD, `Could not download: ${errMsg(errors[0])}.`))) return null
  for (const e of errors) await failedDownload(router, m, e)
  if (paths.length === 0) return null
  router.intake?.noteFiles(m.intakeKeys ?? [], files)
  if (m.album?.[0]?.kind === 'photo') meta.image_path = paths[0]
  else meta.file_path = paths[0]
  meta.album_count = String(paths.length)
  return [routed || `(album: ${paths.length} files)`, ...paths.map((p) => `file: ${p}`)].join('\n')
}

// Downloads media and returns the message body, or null if the message should not be delivered.
export async function mediaBody(router: Router, m: Inbound, routed: string, meta: Record<string, string>): Promise<string | null> {
  if (m.album && m.album.length > 0) return albumBody(router, m, routed, meta)
  if (m.fileSize !== undefined && m.fileSize > MAX_INBOUND_BYTES) {
    await say(router, 'File is over the 20 MB Bot API limit; not delivered.', m.messageId, inboundTarget(router, m))
    return null
  }
  const name = sanitizeFileName(m.fileName ?? `${m.kind}.bin`)
  startInboxPrune(router)
  try {
    if (m.kind === 'voice') {
      const dest = voiceInboxPath(router, m)
      // A Retry uses the audio that was kept; else it is downloaded (again).
      if (!audioKept(router, m, dest)) await download(router, m.fileRef, dest)
      router.intake?.noteFiles(m.intakeKeys ?? [], [{ path: dest, rel: null, name, kind: 'voice' }])
      let echo: VoiceEcho | null
      let kept = false
      try {
        crashPoint('prepare:transcribe-mid')
        echo = await transcribeVoice(router, m, dest)
        // From here on the text stands for the audio, which goes.
        router.intake?.noteFiles(m.intakeKeys ?? [], [], echo?.raw ?? null)
      } catch (e) {
        emit('warn', 'voice', `transcription failed: ${errMsg(e)}`)
        // Mode "keep": the message waits with its audio, and the owner gets Retry / Drop.
        kept = await keepFailed(router, m, WAIT_TRANSCRIPTION, `Could not transcribe: ${errMsg(e)}.`)
        if (kept) return null
        noteProblem(m, 'transcription failed')
        await sayMustSee(router, `transcription failed: ${errMsg(e)}`, m.messageId, inboundTarget(router, m))
        return null
      } finally {
        // The transcript is all that goes on; the note path downloads the file again if it needs it.
        if (!kept) rmSync(dest, { force: true })
      }
      if (!echo) {
        await say(router, 'no speech detected; not delivered.', m.messageId, inboundTarget(router, m))
        return null
      }
      await sendVoiceEcho(router, m, echo)
      meta.voice = 'true'
      traceInbound(router, m.messageId, { text: echo.clean, raw: echo.raw })
      return routed ? `${routed}\n${echo.clean}` : echo.clean
    }
    if (m.kind === 'photo') {
      const f = incomingFile(router, m, 'photo.jpg')
      await download(router, m.fileRef, f.dest)
      router.intake?.noteFiles(m.intakeKeys ?? [], [{ path: f.dest, rel: f.rel, name: 'photo.jpg', kind: 'photo' }])
      traceInbound(router, m.messageId, { attachments: f.rel ? [f.rel] : [] })
      meta.image_path = f.dest
      return routed || '(photo)'
    }
    const f = incomingFile(router, m, name)
    await download(router, m.fileRef, f.dest)
    router.intake?.noteFiles(m.intakeKeys ?? [], [{ path: f.dest, rel: f.rel, name, kind: m.kind }])
    traceInbound(router, m.messageId, { attachments: f.rel ? [f.rel] : [] })
    meta.file_path = f.dest
    meta.file_name = name
    return routed || `(${m.kind}: ${name})`
  } catch (e) {
    if (await keepFailed(router, m, WAIT_DOWNLOAD, `Could not download: ${errMsg(e)}.`)) return null
    await failedDownload(router, m, e)
    return null
  }
}

// Hands a prepared message to a session. False if the session has no connection (the user is told). A session that
// is mid-turn still gets the message at once (Claude Code queues it): the message gets a 'queued' reaction, else 'seen'.
// The replied-to text in front of a message body, the one form for every session: `[reply to #<n>: "<text>"]`, or
// `[reply to #<n>, quoting: "<selection>"]` when the owner selected part of the message (Telegram's partial quote). The
// text is cut to REPLY_QUOTE_MAX characters. A message without a reply is returned as it is. Applied once, in send().
export const REPLY_QUOTE_MAX = 500
// The text as shown in a quote: cut to REPLY_QUOTE_MAX characters, with an ellipsis when cut.
function quoteText(text: string): string {
  const chars = Array.from(text)
  return chars.length > REPLY_QUOTE_MAX ? `${chars.slice(0, REPLY_QUOTE_MAX).join('')}…` : text
}
// A reply to one of the session's own messages, sent in the same context (see contextStamp), gets a short quote:
// the first SHORT_QUOTE_MAX characters, the `[name] ` prefix dropped. The full text is in read_message.
export const SHORT_QUOTE_MAX = 80
// True when the message replies to a message this session sent in its current context, and the reply is not a partial quote.
function isOwnReply(router: Router, s: Session, m: Inbound): boolean {
  if (m.replyToId === null || m.replyToText === null || m.replyQuoted || s.agent !== 'claude') return false
  const e = router.msgMap.get(m.replyToId)
  return e !== undefined && e.key === s.key && e.ctx === contextStamp(s)
}
// The last two arguments of withReplyQuote for a message to this session. With config outbox "memory" the store is not
// asked: the quote is made from the text in the chat, as ever.
function ownQuote(router: Router, s: Session, m: Inbound): [Session | null, string | null] {
  if (!isOwnReply(router, s, m)) return [null, null]
  if (router.outbox === 'memory' || m.replyToId === null) return [s, null]
  try {
    return [s, router.intake?.messages.outboxBodyOf(m.replyToId) ?? null]
  } catch (e) {
    router.logger.log(`outbox read failed: ${errMsg(e)}`)
    return [s, null]
  }
}
// The short quote of the session's own message: its text without the `[label] ` prefix (or the older `[name·id] ` and
// `[name] ` ones, which messages sent before keep), cut to SHORT_QUOTE_MAX.
function shortQuoteText(text: string, own: Pick<Session, 'name' | 'backendSessionId'>): string {
  const dotted = own.backendSessionId ? [`[${own.name}·${chatId(own.backendSessionId)}] `] : []
  const prefix = [`[${labelOf(own)}] `, ...dotted, `[${own.name}] `].find((p) => text.startsWith(p)) ?? ''
  const body = text.slice(prefix.length)
  const chars = Array.from(body)
  return chars.length > SHORT_QUOTE_MAX ? `${chars.slice(0, SHORT_QUOTE_MAX).join('')}…` : body
}
// `linked` are lines from linkedLines (the home-chat links of the message), placed between the quote and the body.
// `own` is the session when the message replies to its own message (isOwnReply): that quote is short.
// `ownBody` is that message as the outbox stored it (ownBodyOf), when it did: the quote is taken from it, because the
// text in the chat also carries a visible id and notes that the session never wrote.
export function withReplyQuote(
  m: Inbound, body: string, linked: readonly string[] = [], own: Pick<Session, 'name' | 'backendSessionId'> | null = null, ownBody: string | null = null,
): string {
  const lines: string[] = []
  if (own !== null && m.replyToId !== null && ownBody !== null && !m.replyQuoted) {
    lines.push(`[reply to #${wireNum(m.replyToId)} (your message): "${shortQuoteText(ownBody, own)}"]`)
  } else if (own !== null && m.replyToId !== null && m.replyToText !== null && !m.replyQuoted) {
    lines.push(`[reply to #${wireNum(m.replyToId)} (your message): "${shortQuoteText(m.replyToText, own)}"]`)
  } else if (m.replyToText !== null) {
    const to = m.replyToId === null ? 'reply to' : `reply to #${wireNum(m.replyToId)}`
    lines.push(m.replyQuoted ? `[${to}, quoting: "${quoteText(m.replyToText)}"]` : `[${to}: "${quoteText(m.replyToText)}"]`)
  }
  lines.push(...linked)
  return lines.length === 0 ? body : `${lines.join('\n')}\n${body}`
}

// At most this many home-chat links of one message are inlined.
export const LINKED_MAX = 3
// A t.me/c/<chat>/<msg> link (with an optional topic) in a message text.
const CHAT_LINK = /(?:https?:\/\/)?(?:www\.)?t\.me\/c\/\d+(?:\/\d+){1,2}/g

// The home-chat links in a message, as `[linked #<n>: "<text>"]` (the text cut as a reply quote is) or
// `[linked #<n>: not in the chat log]`. The first LINKED_MAX distinct links, in order. Links to other chats are skipped,
// and nothing is inlined when the home chat is not known (home null). `find` gives a message's text, or null.
export function linkedLines(text: string, home: string | null, find: (id: MessageId) => string | null): string[] {
  if (home === null) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const [link] of text.matchAll(CHAT_LINK)) {
    const ref = parseMessageRef(link, home)
    if (ref === null || !('id' in ref) || ref.via !== 'home' || seen.has(ref.id)) continue
    seen.add(ref.id)
    const found = find(ref.id)
    out.push(found === null ? `[linked #${wireNum(ref.id)}: not in the chat log]` : `[linked #${wireNum(ref.id)}: "${quoteText(found)}"]`)
    if (out.length === LINKED_MAX) break
  }
  return out
}

// The inlined lines for a message's home-chat links, read from the chat log. No lines when the router has no home chat
// or the config cannot be read.
function linkedFor(router: Router, text: string): string[] {
  const home = chatInternalOf(router.groupId)
  if (home === null || !text.includes('t.me/c/')) return []
  let root: string
  try {
    root = chatLogRoot(currentTgConfig(), homedir())
  } catch {
    return []
  }
  return linkedLines(text, home, (id) => findInLog(root, id)?.text ?? null)
}

// The session an owner message was delivered to, kept so that an edit of the message finds it. Bounded, oldest out first.
export const DELIVERED_CAP = 1000
function rememberDelivery(router: Router, messageId: MessageId, s: Session): void {
  router.deliveredTo.delete(messageId)
  router.deliveredTo.set(messageId, { key: s.key, name: s.name, cwd: s.cwd })
  if (router.deliveredTo.size > DELIVERED_CAP) router.deliveredTo.delete(router.deliveredTo.keys().next().value as MessageId)
}

// In front of a message that a session may have got already, before the router was restarted.
export const REPEAT_LINE = '(possible repeat after a restart)'

// What the owner reads under a message that is kept for its session (mode "keep").
// The line under a message that waits its turn: its session is connected, and earlier messages for it go first.
export function behindLine(s: Pick<Session, 'name'>): string {
  return `Earlier messages for ${s.name} go first. I keep this one and send it right after them.`
}

export function keptLine(s: Pick<Session, 'name'>): string {
  return `${s.name} is not connected. I keep your message and send it when it is back.`
}

// Mode "keep": the session cannot take the message now, so its row waits with the session as its target and with what the
// session will get. The owner is told once: a message that waits again after a wake (`woken`) was told about already.
// `behind`: the session is there, and the message only waits its turn behind earlier ones.
async function keep(router: Router, s: Session, m: Inbound, p: Prepared, woken: boolean, behind = false): Promise<false> {
  const intake = router.intake
  const keys = m.intakeKeys ?? []
  intake?.notePrepared(keys, p)
  settle(router, m, 'queued', { session: s.name, reason: WAIT_NOT_CONNECTED, target: sessionRef(s) })
  // The dispatcher looks at the row itself, and it has told the owner before.
  if (woken) return false
  // The owner is promised only what the store holds. A message without a row that waits now (it has no row, or the store
  // refused the wait) is not kept: it ends as it does without this mode.
  const id = intake?.rowOf(keys) ?? null
  const row = id === null ? null : intake?.messages.get(id) ?? null
  if (flowOf(m) === undefined || row?.state !== 'waiting' || row.reason !== 'not-connected') {
    settle(router, m, 'failed', { session: s.name, reason: 'not connected' })
    await say(router, notConnected(s), m.messageId, inboundTarget(router, m))
    return false
  }
  // The reaction is not followed for the session: the hand-over sets the next one.
  router.chat.react(m.messageId, 'held').catch(() => {})
  // A message the owner sent on has no age limit any more, so no question comes by itself: its line has a Drop button.
  const line = behind ? behindLine(s) : keptLine(s)
  if (row.lateOk) await askOwner(router, row, m, `${line} It goes however late that is.`, { dropOnly: true })
  else await say(router, line, m.messageId, inboundTarget(router, m))
  return false
}

// `woken`: the message comes from the dispatcher (dispatch.ts), which keeps the order itself.
export async function send(router: Router, s: Session, m: Inbound, p: Prepared, opts: { bypassGate?: boolean; repeat?: boolean; woken?: boolean } = {}): Promise<boolean> {
  const keeps = router.intake?.keeps === true
  // In mode "keep" a message does not overtake an older one that waits for this session: it waits too. That holds for a
  // message the owner released from a hold as well: order comes first, and the dispatcher hands it over in its turn.
  if (keeps && !opts.woken && mustWaitInOrder(router, s, m)) return keep(router, s, m, p, false, canReceiveNow(router, s))
  if (keeps ? !canReceiveNow(router, s) : !router.agentFor(s.key).isConnected(s.key)) {
    if (keeps) return keep(router, s, m, p, opts.woken === true)
    settle(router, m, 'failed', { session: s.name, reason: 'not connected' })
    await say(router, notConnected(s), m.messageId, inboundTarget(router, m))
    return false
  }
  // A stale turn (no Stop, no activity for a while) is over: the reactions of its messages are settled first.
  if (s.inTurn && !turnBusy(s, router.clock.now())) advance(router, s, 'idle')
  // The gate point: an addon may hold the message instead of delivering it. A release is sent with the gate skipped.
  if (!opts.bypassGate && (await holdForGate(router, s, m, p))) return true
  const now = router.clock.now()
  const busy = turnBusy(s, now)
  const meta = { ...p.meta, ts: new Date(now).toISOString() }
  const content = (opts.repeat ? `${REPEAT_LINE}\n` : '') + (m.forwarded ? FORWARD_PREFIX : '') + withReplyQuote(m, p.body, linkedFor(router, m.text), ...ownQuote(router, s, m))
  router.intake?.noteStep(m.intakeKeys ?? [], 'deliver', sessionRef(s))
  crashPoint('deliver:after-step')
  // The agent may hold no delivery for a session that is still starting: then the user is told, as for a lost connection.
  if (!router.agentFor(s.key).sendToSession(s.key, content, meta)) {
    if (keeps) return keep(router, s, m, p, opts.woken === true)
    settle(router, m, 'failed', { session: s.name, reason: 'not connected' })
    await say(router, notConnected(s), m.messageId, inboundTarget(router, m))
    return false
  }
  crashPoint('deliver:after-send')
  rememberDelivery(router, m.messageId, s)
  // The newest delivered message is the one the session's answers address (see pendingTg in brain/sessions.ts).
  s.pendingTg = { messageId: m.messageId, thread: m.chat.kind === 'home' ? m.chat.thread : null, replied: false }
  s.phoneTurn = true
  // A message delivered mid-turn waits for the running turn's Stop, which must not end its phone turn (see onTurnEnded).
  s.phoneQueued = busy
  s.taskTurn = m.origin === 'addon'
  traceInbound(router, m.messageId, {
    target: { type: 'session', name: s.name },
    topic_id: sendTarget(router, 'answer', s).thread ?? null,
    backend: SESSION_BACKEND,
  })
  markInbound(s, now)
  pushHistory(s, 'user', p.body, router.secrets)
  router.audit.event({ event: 'inbound', session: s.name, kind: m.kind, length: p.body.length, forwarded: m.forwarded, busy })
  track(router, s, m.messageId, busy ? 'queued' : 'seen')
  settle(router, m, 'delivered', { session: s.name, target: sessionRef(s), repeat: opts.repeat })
  crashPoint('deliver:after-handed')
  return true
}

// Asks the gate providers about a message (the gate point, cost-guard). Forwarded messages and an addon's own prompts (a
// spawned session's first message, origin 'addon') are never gated. Origin is set by the router, never by the chat.
// True when an addon held the message: it is kept in router.holds for that addon to release or drop. A failing gate lets the message pass. A session mid-turn
// is never gated: its cache is in use, and the message is queued into the running turn.
async function holdForGate(router: Router, s: Session, m: Inbound, p: Prepared): Promise<boolean> {
  if (!router.addons?.gate || m.forwarded || m.origin === 'addon') return false
  if (turnBusy(s, router.clock.now())) return false
  let hit: { addon: string } | null
  try {
    hit = (await router.addons.gate({
      session: { name: s.name, cwd: s.cwd, backendSessionId: s.backendSessionId },
      messageId: m.messageId,
      kind: m.kind,
      length: p.body.length,
    })) ?? null
  } catch (e) {
    router.logger.log(`gate failed, message passes: ${errMsg(e)}`)
    return false
  }
  if (!hit) return false
  // Mode "keep": the hold is also the message's row, with the addon's name, so a start after a restart reads it back.
  const keeps = router.intake?.keeps === true
  router.holds.put({ sessionKey: s.key, m, p, addon: hit.addon, heldAt: router.clock.now(), ...(keeps ? { ref: sessionRef(s) } : {}) }, keeps)
  track(router, s, m.messageId, 'held')
  if (keeps) router.intake?.notePrepared(m.intakeKeys ?? [], p)
  settle(router, m, 'queued', { session: s.name, reason: WAIT_HELD, target: sessionRef(s), ...(keeps ? { detail: hit.addon } : {}) })
  router.audit.event({ event: 'held', session: s.name, addon: hit.addon, kind: m.kind, length: p.body.length })
  return true
}

export async function deliver(router: Router, s: Session, m: Inbound, routed: string, prepared?: Prepared): Promise<void> {
  // In mode "keep" the message is prepared first (the voice note is text, the files are here), so that a row which waits
  // for its session holds what the session will get; send() then makes it wait.
  if (router.intake?.keeps !== true && !router.agentFor(s.key).isConnected(s.key)) {
    settle(router, m, 'failed', { session: s.name, reason: 'not connected' })
    return say(router, notConnected(s), m.messageId, inboundTarget(router, m))
  }
  const p = prepared ?? (await prepare(router, m, routed))
  if (p) await send(router, s, m, p)
  else settleNotDelivered(router, m)
}
