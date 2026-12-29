// Router outbound: sends to Telegram through each session's outbound ledger, file rules, the message map and its save.
import { labelOf } from '../brain/sessions.ts'
import { basename, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { legacyEnvFile, notifyEnvFile, secretsFilePaths } from '../config.ts'
import type { Kind } from '../adapters/channel/protocol.ts'
import { errMsg } from './log.ts'
import { outboundKeys, type OutboundSource, type Part } from './outbound.ts'
import type { Rows } from './state.ts'
import { AUTO_IMAGE_MAX_BYTES, DENY_HOME, fileAllowed, isInsideDir, strictRootAllowed, findImagePaths, formatForSession, isImagePath, textLimit, markSent, pushHistory, type Session, type SessionFormat, type SessionKey, type MsgEntry } from './state.ts'
import { newChatLine, type ChatLineInput, type ChatTrace } from '../brain/chatlog.ts'
import { redact } from '../brain/common.ts'
import type { Router } from './core.ts'
import { dropTopicNext } from './shared.ts'
import type { MessageId, SendTarget, ThreadId } from '../brain/chat-types.ts'
import type { Inbound } from '../brain/chat-types.ts'
import { ChunkSendError } from '../brain/outbound-queue.ts'
import { DEFAULT_LEVEL, type NotifyLevel } from '../brain/notify-level.ts'
import { inTopic, outKindFor, sendTarget } from './topics.ts'
import { contextStamp } from '../brain/msgmap.ts'
import { MARK_ROOM } from '../brain/outbox-label.ts'
import { attachOutbox, openShadow, sayDurable, sendAnswerDurable, type Shadow } from './outbox.ts'

// Realpaths of the secrets files the router reads (the resolved secrets file and the legacy one). A file that does not
// exist has no realpath, so its path is used as given.
export function secretFilesOf(router: Router): string[] {
  // An invalid STOLIK_ENV_FILE is reported at start; here it only means the router's secrets path is not added.
  let secrets: string[]
  try {
    secrets = secretsFilePaths(process.env, router.home)
  } catch {
    secrets = [notifyEnvFile(router.home)]
  }
  return [...secrets, legacyEnvFile(router.home)].map((p) => router.platform.realpath(p) ?? p)
}

// A folder's realpath, or the path as given when the platform does not know it.
function resolvedOr(router: Router, path: string): string {
  return router.platform.realpath(path) ?? path
}

// The folders the file rules place a file in: the path as written, the router's state folder (as configured and as
// resolved), its attachments folder (resolved: a received attachment is compared by its realpath) and the refused home
// folders and files (resolved: they may be links).
function outboundPlaces(router: Router, written: string): NonNullable<Parameters<typeof fileAllowed>[3]> {
  return {
    written,
    stateDir: [router.stateDir, resolvedOr(router, router.stateDir)],
    inboxDir: resolvedOr(router, router.inboxDir),
    denied: new Map(DENY_HOME.map((entry) => [entry, resolvedOr(router, `${router.home}/${entry}`)])),
  }
}

// The session's folder as a strict root. None for a sender without a process (its folder is only a claim), and none for a
// folder that holds the home folder (home itself, /home, /): that would allow almost everything.
function sessionRoot(router: Router, s: Session): string | null {
  if (!s.cwd || s.pid === null) return null
  const root = resolvedOr(router, s.cwd)
  return isInsideDir(resolvedOr(router, router.home), root) ? null : root
}

// The file rules for one file: the refuse rules, then in strict mode (config outboundFiles) the folder roots: the session's
// folder, the attachments folder and the temp folder, all by realpath. Without a session (an outbox row whose session is
// not registered) there is no session root: the rules are never wider for a session that is only a name on disk.
function fileVerdict(router: Router, s: Session | null, written: string, real: string): { ok: true } | { ok: false; reason: string } {
  const verdict = fileAllowed(real, router.home, secretFilesOf(router), outboundPlaces(router, written))
  if (!verdict.ok || router.outboundFiles !== 'strict') return verdict
  return strictRootAllowed(real, {
    session: s ? sessionRoot(router, s) : null,
    inbox: resolvedOr(router, router.inboxDir),
    temp: resolvedOr(router, tmpdir()),
  })
}

// Resolves paths to realpaths and applies the outbound file rules. The realpath is what gets sent.
export function resolveOutboundFiles(router: Router, files: string[], s: Session): { paths: string[] } | { error: string } {
  const paths: string[] = []
  for (const f of files) {
    if (!isAbsolute(f)) return { error: `refused: not an absolute path` }
    const real = router.platform.realpath(f)
    if (!real) return { error: 'refused: file not found' }
    const refusal = outboundFileRefusal(router, s, f, real)
    if (refusal !== null) return { error: refusal }
    paths.push(real)
  }
  return { paths }
}

// The checks of one file at its realpath: a regular file, under the upload limit, allowed by the file rules of the
// config as it is now. Null when it may be sent, else the reason; a refusal by the rules is audited. `s` null: no session.
function outboundFileRefusal(router: Router, s: Session | null, written: string, real: string): string | null {
  const st = router.platform.fileInfo(real)
  if (!st) return 'refused: file not found'
  return factsRefusal(router, st) ?? rulesRefusal(router, s, written, real)
}

// A regular file under the chat's upload limit, or the reason it is not.
function factsRefusal(router: Router, st: { isFile: boolean; size: number }): string | null {
  if (!st.isFile) return 'refused: not a regular file'
  return st.size > router.chat.capabilities.files.maxUploadBytes ? tooLarge(router) : null
}

function tooLarge(router: Router): string {
  // Telegram's wording is unchanged; another app's notice names its own limit.
  const mb = Math.round(router.chat.capabilities.files.maxUploadBytes / (1024 * 1024))
  const app = router.chat.capabilities.displayName
  return `refused: larger than ${mb} MB${app === 'Telegram' ? '' : ` (the ${app} upload limit)`}`
}

// The file rules, with the audit line of a refusal.
function rulesRefusal(router: Router, s: Session | null, written: string, real: string): string | null {
  const verdict = fileVerdict(router, s, written, real)
  if (verdict.ok) return null
  router.audit.event({ event: 'refused_file', reason: verdict.reason })
  return verdict.reason
}

// A file that failed its checks at the moment of its send. It was not sent, and another try would be refused the same
// way: the part fails for good.
export class FileRefused extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'FileRefused'
  }
}

export const FILE_CHANGED = 'refused: the file is not the one the answer named'

// The bytes of a file an outbox row names, read at the moment of the send: the row can be much older than its send (a
// retry, a restart), and its path may lead somewhere else by now. The file is opened once and read through that
// descriptor (PlatformPort.readChecked), so what is checked is what goes out, whatever happens to the path afterwards.
// The checks are those of resolveOutboundFiles, on the opened file: a regular file under the limit; the stored path, a
// realpath when it was stored, is still its own realpath and still names the opened file; today's file rules allow it.
// Throws FileRefused. `s` null: the row's session is not registered, so no session folder widens the rules.
export function readCheckedFile(router: Router, s: Session | null, stored: string): { data: Uint8Array; name: string } {
  const changed = (): string => {
    router.audit.event({ event: 'refused_file', reason: FILE_CHANGED })
    return FILE_CHANGED
  }
  const res = router.platform.readChecked(stored, router.chat.capabilities.files.maxUploadBytes, (f) => {
    const facts = factsRefusal(router, f)
    if (facts !== null) return facts
    if (f.real !== stored || !f.same) return changed()
    return rulesRefusal(router, s, stored, f.real)
  })
  if (res.ok) return { data: res.data, name: basename(stored) }
  if (res.why === 'refused') throw new FileRefused(res.reason)
  if (res.why === 'not-found') throw new FileRefused('refused: file not found')
  if (res.why === 'link') throw new FileRefused(changed())
  if (res.why === 'not-regular') throw new FileRefused('refused: not a regular file')
  if (res.why === 'grew') throw new FileRefused(tooLarge(router))
  throw new FileRefused(`refused: the file could not be read (${res.reason})`)
}

// The backend every session-bound chat line names (design §4.11).
export const SESSION_BACKEND = 'claude-code'

// Sends a message to the user: text chunks, then files, then images named in the text. Goes through the session's
// outbound ledger, so a retry of the same message joins or reuses the first send, and a failed send resends only the
// parts that failed. The text chunks go out as one group (sendChunks), so an urgent send cannot land between them.
// Throws when a required part fails.
// The session's ledger is kept in the store (StorePort), so a retry after a router restart is still deduplicated.
// Attaching is idempotent (once per ledger). The router attaches when a session is claimed (core.ts), so the restored
// rows are read back before the first Stop-forward or requested-dedupe check; this call also covers the first send.
// The prune timer is started by the router at start (core.ts), not here.
export function attachLedger(router: Router, s: Session): void {
  s.outbound.attach(router.store, s.key, (msg) => router.logger.log(msg), attachOutbox(router, s))
}

// Returns whether the message was a duplicate of one just sent (nothing was sent then; see DUPLICATE_WINDOW_MS).
// `level` decides whether it pings (src/brain/notify-level.ts). Its topic is never muted yet, so muted is false.
export async function sendForSession(
  router: Router,
  s: Session,
  text: string,
  kind: Kind,
  paths: string[],
  source: OutboundSource,
  format: SessionFormat = 'markdown',
  level: NotifyLevel = DEFAULT_LEVEL,
): Promise<{ deduped: boolean; messageIds: MessageId[]; queued?: boolean }> {
  attachLedger(router, s)
  if (router.outbox === 'durable') return sendAnswerDurable(router, s, text, kind, paths, source, format, level)
  // "shadow": this path sends, and the outbox row is written beside it. Room is left in every chunk for the visible id.
  const shadow = router.outbox === 'shadow'
  const texts = text.trim() ? formatForSession(labelOf(s), text, router.secrets, format, textLimit(router.chat) - (shadow ? MARK_ROOM : 0)) : []
  const beside = shadow ? openShadow(router, s, text, kind, paths, source, format, level, texts.length) : undefined
  const parts: Part[] = [
    ...(texts.length > 0 ? [{ kind: 'text', value: texts[0], chunks: texts } as Part] : []),
    ...paths.map((value): Part => ({ kind: 'file', value, photo: isImagePath(value) })),
    // Problems with these never fail the message.
    ...mentionedImages(router, s, text, paths).map((value): Part => ({ kind: 'file', value, photo: true, optional: true })),
  ]
  // The session's topic (or General). `to` moves to a new topic when the old one is gone (see inTopic).
  let to: SendTarget = { ...sendTarget(router, outKindFor(kind, source), s), session: String(s.key) }
  const res = await s.outbound.send({
    keys: outboundKeys(kind, text, paths),
    source,
    parts,
    now: router.clock.now(),
    deliver: async (part, index) => {
      try {
        if (part.kind === 'text') {
          const r = await inTopic(router, s, to, (t) => sendChunkPart(router, s, kind, source, text, part, t, format, level, beside))
          to = r.to
          return r.value
        }
        beside?.fileStart(index)
        const r = await inTopic(router, s, to, async (t) => ({ id: await router.chat.sendFile(part.value, part.photo === true, { ...t, level }), t }))
        to = r.to
        const id = r.value.id
        beside?.fileDone(index, id)
        recordMsg(router, s, id, to.thread ?? null)
        logOutgoing(router, {
          kind,
          text: '',
          attachments: [part.value],
          target: { type: 'session', name: s.name },
          tg_message_id: id,
          topic_id: to.thread ?? null,
          backend: SESSION_BACKEND,
        })
        router.audit.event({ event: 'outbound', kind, session: s.name, length: 0, files: 1, message_id: id })
        return id
      } catch (e) {
        if (part.optional) router.logger.debug(`image attach failed for ${part.value}: ${errMsg(e)}`)
        beside?.failed(e)
        throw e
      }
    },
  })
  beside?.close(res.ok)
  if (!res.ok) throw new Error(res.error ?? 'send failed')
  if (res.messageIds.length > 0) markSent(s, kind, router.clock.now())
  return { deduped: res.deduped && res.messageIds.length > 0, messageIds: res.messageIds }
}

// The message an answer quotes: the session's pending Telegram message, when this text is the session's answer to it
// (a response or the end-of-turn text), it is in the same topic, and no answer has quoted it yet. Undefined otherwise.
export function quotedMessage(s: Session, kind: Kind, source: OutboundSource, to: SendTarget): MessageId | undefined {
  const pending = s.pendingTg
  if (!pending || pending.replied || kind !== 'response') return undefined
  if (source !== 'reply' && source !== 'hook') return undefined
  if ((to.thread ?? null) !== pending.thread) return undefined
  return pending.messageId
}

// The text chunks of one message as one group. A partly sent group keeps only its unsent chunks in the part (the
// ledger stores that object, so a retry sends the rest). Returns the message ids of all chunks. The first chunk quotes the
// pending message when quotedMessage says so; once it has gone out, that message counts as answered.
// `beside` (config outbox "shadow"): the chunks go to the chat with their visible ids, and each one is recorded as it goes.
// The chat log, the audit line and the unsent rest keep the chunks as they are without the ids.
async function sendChunkPart(router: Router, s: Session, kind: Kind, source: OutboundSource, text: string, part: Part, to: SendTarget, format: SessionFormat, level: NotifyLevel, beside?: Shadow): Promise<MessageId[]> {
  const chunks = part.chunks ?? [part.value]
  const marked = beside?.texts(chunks)
  const quote = quotedMessage(s, kind, source, to)
  const sendTo: SendTarget & { replyTo?: MessageId; format?: 'markdown'; level?: NotifyLevel } = { ...to, ...(quote === undefined ? {} : { replyTo: quote }), ...(format === 'markdown' ? { format: 'markdown' as const } : {}), level }
  let ids: MessageId[]
  try {
    ids = await (marked ? router.chat.sendChunks(marked.texts, { ...sendTo, ...marked.hooks }) : router.chat.sendChunks(chunks, sendTo))
  } catch (e) {
    if (e instanceof ChunkSendError) {
      if (quote !== undefined && e.sentIds.length > 0 && s.pendingTg) s.pendingTg.replied = true
      recordChunks(router, s, kind, chunks.slice(0, e.sentIds.length), e.sentIds, to)
      part.chunks = chunks.slice(e.sentIds.length)
    }
    throw e
  }
  if (quote !== undefined && s.pendingTg) s.pendingTg.replied = true
  recordChunks(router, s, kind, chunks, ids, to)
  pushHistory(s, 'agent', text, router.secrets)
  return ids
}

// Records, logs and audits each chunk that went out.
function recordChunks(router: Router, s: Session, kind: Kind, chunks: readonly string[], ids: readonly MessageId[], to: SendTarget): void {
  chunks.forEach((chunk, i) => {
    const id = ids[i]
    recordMsg(router, s, id, to.thread ?? null)
    logOutgoing(router, {
      kind,
      text: chunk,
      attachments: [],
      target: { type: 'session', name: s.name },
      tg_message_id: id,
      topic_id: to.thread ?? null,
      backend: SESSION_BACKEND,
    })
    router.audit.event({ event: 'outbound', kind, session: s.name, length: chunk.length, files: 0, message_id: id })
  })
}

// Real paths of image files named in `text` that pass the same checks as explicit files, minus those already in `explicit`.
export function mentionedImages(router: Router, s: Session, text: string, explicit: readonly string[]): string[] {
  const home = router.home
  const have = new Set(explicit)
  const out: string[] = []
  for (const p of findImagePaths(text, home)) {
    try {
      const real = router.platform.realpath(p)
      if (!real) continue
      if (have.has(real)) continue
      const st = router.platform.fileInfo(real)
      if (!st?.isFile) { router.logger.debug(`image skipped (not a regular file): ${real}`); continue }
      if (st.size > AUTO_IMAGE_MAX_BYTES) { router.logger.debug(`image skipped (over 10 MB): ${real}`); continue }
      const verdict = fileVerdict(router, s, p, real)
      if (!verdict.ok) { router.logger.debug(`image skipped (${verdict.reason}): ${real}`); continue }
      have.add(real)
      out.push(real)
    } catch (e) {
      router.logger.debug(`image skipped (${errMsg(e)}): ${p}`)
    }
  }
  return out
}

// Records a message a session sent, with the topic it went into (null: General). A topic reply finds its session by the
// last message written in that topic (see topicSessionFor). The first message written in a topic by the instance a `/new`
// started there ends that topic's entry (topicNext): the topic's plain messages then route as usual.
export function recordMsg(router: Router, s: Session, messageId: MessageId, thread: ThreadId | null): void {
  const entry: MsgEntry = { key: s.key as SessionKey, name: s.name, cwd: s.cwd, ...(thread !== null ? { thread } : {}), ctx: contextStamp(s) }
  router.msgMap.record(messageId, entry)
  dropTopicNext(router, (n) => n.q.token === s.backendKey)
  scheduleSave(router)
}

// A plain message. General (or the owner's DM) unless `to` names a topic: replies to a message pass its thread.
// `level` is the message's notification level (default: it pings).
// `klass` 'must-see' (a refusal, a waiting line, a start that failed): with config outbox "durable" the text goes through
// the outbox and is tried again while the chat is down. A message with buttons is always sent directly.
export async function say(
  router: Router, text: string, replyTo?: MessageId, to: SendTarget = {}, rows?: Rows, level: NotifyLevel = DEFAULT_LEVEL,
  klass: 'must-see' | 'best-effort' = 'best-effort',
): Promise<void> {
  if (klass === 'must-see' && !rows && router.outbox === 'durable') {
    try {
      return await sayDurable(router, text, replyTo, to, level)
    } catch (e) {
      // The store refused the row: the direct send is what is left.
      router.logger.log(`outbox: notice not stored: ${errMsg(e)}`)
    }
  }
  await sayChecked(router, text, replyTo, to, rows, level)
}

// say for what the owner must see (see say, `klass`).
export function sayMustSee(router: Router, text: string, replyTo?: MessageId, to: SendTarget = {}, level: NotifyLevel = DEFAULT_LEVEL): Promise<void> {
  return say(router, text, replyTo, to, undefined, level, 'must-see')
}

// Like say, and true when the text went out. A notice that did not go out is not counted as told.
export async function sayChecked(router: Router, text: string, replyTo?: MessageId, to: SendTarget = {}, rows?: Rows, level: NotifyLevel = DEFAULT_LEVEL): Promise<boolean> {
  try {
    const id = await router.chat.sendText(text, { replyTo, ...to, ...(rows ? { rows } : {}), level })
    logOutgoing(router, { kind: 'notice', text, tg_message_id: id })
    return true
  } catch (e) {
    router.logger.log(`send failed: ${errMsg(e)}`)
    return false
  }
}

// A bot status notice (starting, still starting, resuming): silent, so it does not ping. Refusals and errors use say.
export function sayStatus(router: Router, text: string, replyTo?: MessageId, to: SendTarget = {}): Promise<void> {
  return say(router, text, replyTo, to, undefined, 'silent')
}

// Chat log (design §4.11): one line for one message the bot sent. Secrets are redacted. Never throws.
export function logOutgoing(router: Router, input: Omit<ChatLineInput, 'ts' | 'dir' | 'text'> & { text: string }): void {
  router.chatLog?.append(newChatLine({ ...input, ts: router.clock.now(), dir: 'out', text: redact(input.text, router.secrets) }))
}

// A routing decision made by a button tap (the message's own line was written before the tap). One General line that
// names the session the message went to. Without a model there are no scores, so scores and gap are null.
export function logRouteDecision(router: Router, m: Inbound, s: Session): void {
  router.chatLog?.append(
    newChatLine({
      ts: router.clock.now(),
      dir: 'in',
      kind: 'route',
      text: '',
      target: { type: 'session', name: s.name },
      topic_id: sendTarget(router, 'answer', s).thread ?? null,
      backend: SESSION_BACKEND,
      scores: null,
      gap: null,
      tg_message_id: m.messageId,
      forwarded: m.forwarded,
    }),
  )
}

// Adds what the handler learned about an incoming message (its target, its saved files, the text it became).
export function traceInbound(router: Router, messageId: MessageId, patch: ChatTrace): void {
  const t = router.chatTrace.get(messageId)
  if (!t) return
  if (patch.text !== undefined) t.text = patch.text
  if (patch.raw !== undefined) t.raw = patch.raw
  if (patch.target !== undefined) t.target = patch.target
  if (patch.attachments) t.attachments = [...(t.attachments ?? []), ...patch.attachments]
  if (patch.topic_id !== undefined) t.topic_id = patch.topic_id
  if (patch.backend !== undefined) t.backend = patch.backend
}

export function scheduleSave(router: Router): void {
  if (router.saveTimer) return
  router.saveTimer = router.clock.setTimer(() => {
    router.saveTimer = null
    saveNow(router)
  }, 2000)
}

export function saveNow(router: Router): void {
  try {
    router.store.writeMsgMap(router.msgMap.serialize())
  } catch (e) {
    router.logger.log(`msgmap save failed: ${errMsg(e)}`)
  }
}
