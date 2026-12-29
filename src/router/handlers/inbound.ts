// Router Telegram messages: lock, rate limit, permission text verdicts, notes, commands and routing to a session.
import { permKept, permKnown, tapPerm } from '../perm-rows.ts'
import { basename } from 'node:path'
import type { Inbound } from '../../brain/chat-types.ts'
import type { MessageId, ThreadId } from '../../brain/chat-types.ts'
import { findTextTarget } from '../ask.ts'
import type { PendingAsk } from '../shared.ts'
import { startableDirs, deliver, deliverable, prepare, send, wireNum } from '../deliver.ts'
import { decideInbound } from '../../brain/inbound.ts'
import { bindGroup } from './group.ts'
import { inboundTarget, topicForThread, topicSessionFor } from '../topics.ts'
import { closeSession } from '../close.ts'
import { parseCommandWord } from '../../brain/commands.ts'
import { parseKeepwarmCommand } from '../../brain/keepwarm.ts'
import type { KeepwarmOutcome } from '../../adapters/keepwarm.ts'
import { openInbound, settle, settleAfter, settleDefault, settleNotDelivered, settleStep, unsettled } from '../outcome.ts'
import { mostRecentInProject, type Session } from '../../brain/sessions.ts'
import { words } from '../../brain/words.ts'
import { parseNewCommand } from '../../brain/topics.ts'
import { muteAckText, muteStatusText, parseSilentCommand, UNMUTED_TEXT, type SilentCommand } from '../../brain/mute.ts'
import { answerAskText } from './ask.ts'
import { resolvePermission } from './callbacks.ts'
import { runPrefix } from './prefix.ts'
import { sendResumeList } from './resume.ts'
import { sendOcList } from './oc-list.ts'
import { sendAddonMenu } from './addons.ts'
import { sendUsage } from './usage.ts'
import { autoStartProfile, quotaBlock, routeByContent } from './route.ts'
import { debugCommand, traceCommand } from './debug.ts'
import { setLocked } from './socket.ts'
import { parseGeneral, type Prefix } from '../../brain/prefixes.ts'
import { hasUserProfiles, profileByWord, profilesText } from '../../brain/profiles.ts'
import { backendStates, backendsCommand } from './backends.ts'
import { newChatLine } from '../../brain/chatlog.ts'
import { say, sayMustSee, sayStatus } from '../send.ts'
import { muteOf, setMute } from '../mute.ts'
import { voiceRawTranscript } from '../voice.ts'
import { LOCK_TEXT, type Prepared, type SpawnQueue } from '../shared.ts'
import { effectiveModel, spawnFor, type SpawnOptions, type StartChoice } from '../spawn.ts'
import { MODEL_RE, PROFILE_NAME_RE } from '../../config.ts'
import { helpText, INBOUND_RATE_LIMIT, INBOUND_RATE_WINDOW_MS, formatList, permissionRefusal, permissionVerdict, resolveMsgRef, resolveProject, chunkText, textLimit, routeInbound, isCommandText, isOwnerUser, liveSummary, type ReplyRef } from '../state.ts'
import { currentTrace, isTraceCommand } from '../../brain/observe.ts'
import { errMsg, log } from '../log.ts'
import { askLocked, canReceiveNow, findSession, noteQuotaAsked, rightsFit, wake } from '../dispatch.ts'
import { WAIT_CHOICE, WAIT_LOCKED, WAIT_QUOTA, WAIT_RATE, lockMarked } from '../intake.ts'
import { keepRow } from '../keep.ts'
import { olderGoesOn } from '../replay.ts'
import { askOwner } from './late.ts'
import { pendingText } from '../../cli/chat.ts'
import type { InboxRow, SessionRef, WaitReason } from '../../brain/messages-types.ts'
import type { Router } from '../core.ts'

// `replay`: the message was accepted by the last run, so the rate limit does not count it again.
export async function onInbound(router: Router, m: Inbound, opts: { replay?: boolean } = {}): Promise<void> {
  // The Telegram adapter only hands over the owner's messages; the brain checks again (ports.ts).
  openInbound(m)
  if (!isOwnerUser(m.fromId, router.ownerId)) return settle(router, m, 'dropped', { reason: 'not_owner' })
  // The message's trace id (the flow started for it) is kept against its Telegram id, for /trace and `stolik trace`.
  const trace = currentTrace()
  if (trace && !opts.replay) router.traces?.recordTrace({ messageId: m.messageId, dir: 'in', trace, at: router.clock.now() })
  const where = m.chat.kind === 'home' ? (m.chat.thread !== null ? `topic ${m.chat.thread}` : 'group') : 'DM'
  log(`inbound ${m.kind} in ${where}`)
  // Every message the owner sends gets one chat-log line, written when it is done: by then its target and files are known.
  router.chatTrace.set(m.messageId, {})
  try {
    await handleInbound(router, m, opts.replay === true)
  } catch (e) {
    settle(router, m, 'failed', { reason: 'error' })
    throw e
  } finally {
    // A flow that ended without an outcome is shown as dropped, so the gap is visible (undelivered script).
    if (unsettled(m)) settle(router, m, 'dropped', { reason: 'unclassified' })
    logIncoming(router, m)
  }
}

// Chat log (design §4.11): the incoming line. Never throws.
function logIncoming(router: Router, m: Inbound): void {
  const t = router.chatTrace.get(m.messageId) ?? {}
  router.chatTrace.delete(m.messageId)
  router.chatLog?.append(
    newChatLine({
      ts: router.clock.now(),
      dir: 'in',
      kind: m.kind,
      text: t.text ?? m.text,
      raw: t.raw ?? null,
      target: t.target ?? null,
      topic_id: t.topic_id ?? null,
      backend: t.backend ?? null,
      scores: null,
      gap: null,
      attachments: t.attachments ?? [],
      tg_message_id: m.messageId,
      reply_to: m.replyToId,
      forwarded: m.forwarded,
    }),
  )
}

// Mode "keep": whether a message waits for the rate limit and may still go on by itself.
function waitsForRate(router: Router): boolean {
  const intake = router.intake
  return intake?.keeps === true && intake.messages.open().some((r) => r.state === 'waiting' && r.reason === 'rate-limit' && r.askedAt === null)
}

// The kept messages go on when the limit has room: looked at when the window of the limit has passed (and at every sweep).
const rateTimers = new WeakSet<Router>()
function wakeAfterRate(router: Router): void {
  if (rateTimers.has(router)) return
  rateTimers.add(router)
  router.clock.setTimer(() => {
    rateTimers.delete(router)
    void wake(router, { reason: 'rate-limit' }).catch((e: unknown) => router.logger.log(`kept messages not woken: ${errMsg(e)}`))
    if (waitsForRate(router)) wakeAfterRate(router)
  }, INBOUND_RATE_WINDOW_MS + 1000)
}

async function handleInbound(router: Router, m: Inbound, replay: boolean): Promise<void> {
  // Mode "keep": a message that came in during a lock (marked in its row at intake) and that the owner has not sent on is
  // never handled as a normal message, new or replayed, locked or not: it waits as locked and the owner is asked about it.
  // This covers one that is handled only after the unlock, and one the router died on.
  const own = router.intake?.keeps ? router.intake.messages.get(router.intake.rowOf(m.intakeKeys ?? []) ?? -1) : null
  // An album has a row per file, and one of a lock is enough.
  if (own && (lockMarked([m, own.payload]) || router.intake?.lockedIn(m.intakeKeys ?? []))) m.lockedIn = true
  if (own && m.lockedIn && !own.lateOk && !router.locked) {
    const verdict = (m.kind === 'text' || m.kind === 'edited') && !m.forwarded && permissionVerdict(m.text) !== null
    if (verdict || keepRow(router, m, WAIT_LOCKED) === null) return settle(router, m, 'refused', { reason: 'locked' })
    void askLocked(router).catch((e: unknown) => router.logger.log(`locked messages not asked about: ${errMsg(e)}`))
    return
  }
  if (router.locked) {
    // Mode "keep": the owner's message waits for the unlock (the sender was checked before this). Else it is refused.
    // It is never sent on by itself: after the unlock the owner is asked about it (askLocked in dispatch.ts). An approval
    // typed during the lock is not kept at all: a verdict is never replayed.
    const verdict = (m.kind === 'text' || m.kind === 'edited') && !m.forwarded && permissionVerdict(m.text) !== null
    const row = verdict ? null : keepRow(router, m, WAIT_LOCKED)
    const kept = row !== null
    // keepRow marks it as a message of a lock: it never acts as a permission verdict (see below).
    // A replay always says it under the message it is for; a new message says it once.
    if (replay || !router.lockNotified) {
      if (!replay) router.lockNotified = true
      await say(router, LOCK_TEXT, m.messageId, replay ? inboundTarget(router, m) : {})
    }
    if (kept) return
    return settle(router, m, 'refused', { reason: 'locked' })
  }
  const rl = replay ? 'ok' : router.limiter.check(router.clock.now())
  // Mode "keep": a message over the limit waits, and while older ones wait for the limit a new one waits behind them.
  // The same holds while an older kept message is back in the queue behind this one.
  if (!replay && (rl !== 'ok' || waitsForRate(router) || olderGoesOn(router, router.intake?.keeps ? router.intake.rowOf(m.intakeKeys ?? []) : null)) && keepRow(router, m, WAIT_RATE) !== null) {
    if (rl !== 'ok') router.audit.event({ event: 'rate_limited', kind: m.kind })
    // Nothing was dropped, so nothing is reported as dropped later.
    router.limiter.takeDropped()
    if (rl === 'drop-notify') {
      await say(router, `More than ${INBOUND_RATE_LIMIT} messages a minute. I keep the rest and go on in a moment.`, m.messageId, inboundTarget(router, m))
    }
    wakeAfterRate(router)
    return
  }
  if (rl !== 'ok') {
    router.audit.event({ event: 'rate_limited', kind: m.kind })
    if (rl === 'drop-notify') {
      await say(router, `Rate limit: more than ${INBOUND_RATE_LIMIT} messages a minute. Dropping extras.`, m.messageId, inboundTarget(router, m))
    }
    return settle(router, m, 'dropped', { reason: 'rate_limit' })
  }
  // Messages dropped while the limit held are said so, once, with the next message that gets through.
  const dropped = router.limiter.takeDropped()
  if (dropped > 0) await say(router, `${dropped} earlier message${dropped === 1 ? '' : 's'} dropped by the rate limit.`, undefined, inboundTarget(router, m))
  // Which chat the message is in decides what it means (src/brain/inbound.ts). Plain DM mode routes as before.
  const chat = m.chat
  const decision = decideInbound({
    update: 'message',
    chatKind: chat.kind,
    chatId: chat.id,
    fromId: m.fromId,
    ownerUserId: router.ownerId,
    groupId: router.groupId,
    text: m.text,
    forwarded: m.forwarded,
  })
  if (decision.action === 'ignore') return settle(router, m, 'dropped', { reason: 'ignored' })
  if (decision.action === 'bind') return settleStep(router, m, 'command:/bind', 'command', { reason: 'bind' }, () => bindGroup(router, m))
  if (decision.action === 'use-group') {
    const link = router.chat.homeLink?.()
    const at = link ? `: ${link}` : ''
    return settleAfter(router, m, 'refused', { reason: 'use_group' }, sayMustSee(router, `Use the group${at}. Messages here are not routed.`, m.messageId, { dm: true }))
  }
  // /trace as a reply works in any topic, so it comes before the topic rules.
  if (m.kind === 'text' && isTraceCommand(m.text, m.forwarded)) return settleAfter(router, m, 'command', { reason: 'trace' }, traceCommand(router, m))
  // An edit of a delivered message goes to the session that got the original, as a correction. Otherwise the owner is
  // told once (no live session, or a media-only edit).
  if (m.kind === 'edited') {
    // Mode "keep": an edit the owner sent on as a new message is handled as one.
    if (!sentOnAsNew(router, m)) return settleAfter(router, m, 'refused', { reason: 'edit' }, handleEdit(router, m))
    m.kind = 'text'
  }
  if (m.kind === 'unsupported') {
    return settleAfter(router, m, 'refused', { reason: 'unsupported_kind' }, sayMustSee(router, `Can't forward ${m.label ?? 'this kind of message'}. Send it as text or a file.`, m.messageId, inboundTarget(router, m)))
  }
  // A message in a folder topic goes to a session of that folder as it is (no prefixes, no routing). Only the approval
  // verdict, `/new` and the answer to a pending question still apply in a topic.
  // The forum topic the message is in (null: General or a DM). inTopic narrows it.
  const topicThread: ThreadId | null = chat.kind === 'home' ? chat.thread : null
  const inTopic = topicThread !== null
  if (m.kind === 'text' && !m.forwarded) {
    const v = permissionVerdict(m.text)
    const pending = v ? router.pending.get(v.requestId) : undefined
    // Config `buttons` "durable": a prompt of the last run is a row, also while its session is not back.
    const kept = v !== null && permKept(router, v.requestId)
    if (v && kept) {
      if (!isOwnerUser(m.fromId, router.ownerId)) return
      // Never a verdict: a message that came in during a lock, and a message that is handled again after a restart (it is
      // not the owner answering now).
      if (m.lockedIn || replay) {
        const why = m.lockedIn ? 'This came in while the bot was locked' : 'A restart came between this message and now'
        return settleAfter(router, m, 'refused', { reason: 'permission' }, say(router, `${why}, so it is not used as an answer to a permission request. Use the buttons of the request.`, m.messageId, inboundTarget(router, m)))
      }
      // The same path as a tap: the row decides, read once (perm-rows.ts).
      return settleStep(router, m, `command:/${v.behavior}`, 'command', { reason: 'permission' }, async () => {
        const out = tapPerm(router, v.requestId, v.behavior, { key: `text:${String(m.messageId)}`, typed: true })
        if (out.how === 'sent') return out.done
        // The row went away in between: nothing is answered from memory alone.
        if (out.how === 'memory') return void (await say(router, 'Expired or already answered.', m.messageId, inboundTarget(router, m)))
        await (out.how === 'refused' ? sayMustSee : say)(router, out.text, m.messageId, inboundTarget(router, m))
      })
    }
    // Config `buttons` "durable": the request is over (answered, expired, or cut off by a restart). The text is still about
    // it, and is never passed on to a session as a message.
    if (v && !pending && permKnown(router, v.requestId)) {
      if (!isOwnerUser(m.fromId, router.ownerId)) return
      return settleAfter(router, m, 'refused', { reason: 'permission' }, say(router, 'Expired or already answered.', m.messageId, inboundTarget(router, m)))
    }
    if (v && pending) {
      if (!isOwnerUser(m.fromId, router.ownerId)) return
      // A message that came in during a lock is never a verdict, whatever its text is by now and however it came to it.
      if (m.lockedIn) return settleAfter(router, m, 'refused', { reason: 'permission' }, say(router, 'This came in while the bot was locked, so it is not used as an answer to a permission request. Use the buttons of the request.', m.messageId, inboundTarget(router, m)))
      const refusal = permissionRefusal(v.behavior, pending)
      if (refusal) return settleAfter(router, m, 'refused', { reason: 'permission' }, sayMustSee(router, refusal, m.messageId, inboundTarget(router, m)))
      return settleStep(router, m, `command:/${v.behavior}`, 'command', { reason: 'permission' }, () => resolvePermission(router, v.requestId, v.behavior))
    }
  }
  // Own messages only. A voice message is transcribed here (not after routing) so its transcript can be checked
  // for "note"; the prepared body is then reused for delivery, so nothing is downloaded or transcribed twice.
  let prepared: Prepared | undefined
  if (!m.forwarded) {
    if (m.kind === 'voice' && m.text === '') {
      const p = await prepare(router, m, '')
      if (!p) return settleNotDelivered(router, m)
      prepared = p
    }
    // General prefixes (design §4.3). In a folder topic only `/new` is parsed (ticket 22).
    if (!inTopic) {
      const found = generalPrefix(router, m, prepared)
      if (found !== null) return settleStep(router, m, `prefix:${found.prefix.kind}`, 'addon', { reason: 'prefix' }, () => runPrefix(router, found.prefix, m, found.prepared))
    } else if (m.kind === 'text') {
      const start = parseNewCommand(m.text)
      const topicCommand = { reason: 'topic_command' }
      if (start !== null) return settleStep(router, m, 'command:/new', 'command', topicCommand, () => startInTopic(router, m, topicThread, start.body))
      const silentCmd = parseSilentCommand(m.text)
      if (silentCmd !== null) return settleStep(router, m, 'command:/silent', 'command', topicCommand, () => silentInTopic(router, m, topicThread, silentCmd))
      const closeArg = parseCloseArg(m.text)
      if (closeArg !== null) return settleStep(router, m, 'command:/close', 'command', topicCommand, () => closeInTopic(router, m, topicThread, closeArg))
      const keepwarmArg = parseKeepwarmArg(m.text)
      if (keepwarmArg !== null) return settleStep(router, m, 'command:/keepwarm', 'command', topicCommand, () => keepwarmInTopic(router, m, topicThread, keepwarmArg))
      if (isResumeCommand(m.text)) return settleStep(router, m, 'command:/resume', 'command', topicCommand, () => resumeInTopic(router, m, topicThread))
      if (isOcCommand(m.text)) return settleStep(router, m, 'command:/oc', 'command', topicCommand, () => ocInTopic(router, m, topicThread))
    }
    if (m.kind === 'text' && m.text.trim() !== '' && !isCommandText(m.text)) {
      // Group mode: a plain General message is not an answer to a pending ask; only a reply to the ask or a message in
      // the ask's folder topic is (ask.ts findTextTarget): a folder topic answers the one pending ask of its folder.
      const topic = inTopic ? topicForThread(router, topicThread) : undefined
      const group = chat.kind === 'home'
        ? { inTopic: (a: PendingAsk) => topic !== undefined && topic.cwd !== null && topic.cwd === a.session.cwd }
        : null
      const ask = findTextTarget([...router.asks.values()], m.replyToId, group)
      if (ask) return settleStep(router, m, 'command:answer', 'command', { reason: 'ask' }, () => answerAskText(router, ask, m.text.trim()))
    }
  }
  if (inTopic) return settleAfter(router, m, 'refused', { reason: 'topic' }, routeToTopic(router, m, topicThread, prepared))
  // Addon prefixes and commands in General are asked before the message is routed (plan 2.9). Replies to a session
  // message are never captured by an addon.
  if (m.kind === 'text' && !m.forwarded && m.replyToId === null && router.addons) {
    const reply = await router.addons.general(m.text, m.messageId)
    if (reply !== null) {
      settle(router, m, 'addon', { reason: 'general' })
      return reply === '' ? undefined : say(router, reply, m.messageId)
    }
  }
  const now = router.clock.now()
  // A reply or a name goes only to a session that can receive it: with a channel, and not closing.
  const sendable = router.registry.list().filter((x) => x.hasChannel && !router.closing.has(x.key))
  const replyTo: ReplyRef | null =
    m.replyToId !== null ? resolveMsgRef(router.msgMap.get(m.replyToId), sendable) : null
  // A swipe-reply to an addon's own message (modes threads) goes to that addon, not to a session (plan 2.11).
  if (replyTo === null && m.kind === 'text' && !m.forwarded && m.replyToId !== null && router.addons?.reply) {
    if (await router.addons.reply(m.text, m.replyToId, m.messageId)) return settle(router, m, 'addon', { reason: 'reply' })
  }
  const route = routeInbound(m.text, now, {
    live: sendable,
    replyTo,
    attachment: m.kind !== 'text',
    forwarded: m.forwarded,
    resolveProject: (ref) => resolveProject(ref, startableDirs(router)),
  })
  switch (route.type) {
    case 'error':
      return settleAfter(router, m, 'refused', { reason: 'error' }, sayMustSee(router, route.text, m.messageId))
    case 'command':
      return settleStep(router, m, `command:/${route.cmd}`, 'command', { reason: route.cmd }, () => runCommand(router, route.cmd, m, now, route.arg))
    case 'session':
      return deliver(router, route.session, m, route.content, prepared)
    case 'spawn':
      await spawnFor(router, route.project, route.dir, m, route.content, prepared)
      return settleDefault(router, m, 'refused', { reason: 'start' })
    case 'general':
      return settleAfter(router, m, 'refused', { reason: 'general' }, routeByContent(router, route.candidates, m, route.content, prepared))
  }
}

// The prefix of a General message, with the body to use. A voice message's prefix is read from its RAW transcript: the
// cleaned text (voice cleanup) only supplies the body after it, so a cleaner can neither add nor remove a prefix. When the
// cleaned text starts with the same prefix kind, its remainder is the body; otherwise the cleaned text is the body. With no
// raw transcript (not echoed), a voice message has no prefix. Null when there is no prefix.
export function generalPrefix(router: Router, m: Inbound, prepared: Prepared | undefined): { prefix: Prefix; prepared?: Prepared } | null {
  const aliases = profileAliases(router)
  if (!prepared || m.kind !== 'voice') {
    const prefix = parseGeneral(prepared ? prepared.body : m.text, aliases)
    return prefix === null ? null : { prefix, prepared }
  }
  const raw = voiceRawTranscript(router, m.messageId)
  if (raw === null) return null
  const header = parseGeneral(raw, aliases)
  if (header === null) return null
  const clean = prepared.body
  const cleaned = parseGeneral(clean, aliases)
  const body = cleaned !== null && cleaned.kind === header.kind ? cleaned.body : clean
  return { prefix: { ...header, body }, prepared: { body, meta: prepared.meta } }
}

// Every profile alias (lower case), so that "qw stolik: hi" is a prefix like "new stolik: hi".
function profileAliases(router: Router): string[] {
  return [...router.profiles.profiles.values()].flatMap((p) => p.aliases)
}

export const NO_FOLDER_TOPIC_TEXT = 'This topic has no folder. Start a session in General with "new <project>:".'
export const NO_LIVE_IN_FOLDER_TEXT = 'No live session in this folder. Send /new to start one (/new <text> to start it with a message).'

// How long a topic's `/new` instance keeps the topic's plain messages (topicNext) before the entry lapses.
const TOPIC_NEXT_MS = 2 * 60 * 60 * 1000

// The instance a `/new` started in the topic (topicNext), where the topic's plain messages go: 'starting' while its queue
// is in router.spawns, else its live session. Null when the topic has no entry; an entry whose instance is gone is dropped.
// A message older than the `/new` (`messageId`: a voice message is routed after its transcription) routes as if there were none.
function topicNextTarget(router: Router, threadId: ThreadId, messageId: MessageId): { kind: 'starting'; real: string } | { kind: 'session'; s: Session } | null {
  const next = router.topicNext.get(threadId)
  if (next === undefined) return null
  if (router.clock.now() - next.at > TOPIC_NEXT_MS) {
    router.topicNext.delete(threadId)
    return null
  }
  if (router.chat.compareMessages(messageId, next.after) < 0) return null
  if (router.spawns.get(next.real) === next.q) return { kind: 'starting', real: next.real }
  // The session is the one the queue's spawn token made, in the topic's folder, and not closing.
  const rec = topicForThread(router, threadId)
  const s = rec && router.registry.list().find((x) => x.backendKey === next.q.token && x.cwd === rec.cwd && !router.closing.has(x.key))
  if (s) return { kind: 'session', s }
  router.topicNext.delete(threadId)
  return null
}

// A plain message in a folder topic goes to one session of the folder (topicSessionFor): the one it replies to, else the
// one that wrote last in the topic. With no live session in the folder the user is told how to start one, in the topic.
// With no live session in the folder and config startWhenNoSession on, the message (a reply too) starts a session in the
// topic's folder, quota permitting (an explicit folder: no 5-minute cap). A reply's session gets the replied-to text
// first (withReplyQuote, in send). A refusal says why, in the topic.
async function routeToTopic(router: Router, m: Inbound, threadId: ThreadId, prepared?: Prepared): Promise<void> {
  const rec = topicForThread(router, threadId)
  if (!rec || rec.cwd === null) return say(router, NO_FOLDER_TOPIC_TEXT, m.messageId, inboundTarget(router, m))
  // After a `/new` (startInTopic), the topic's plain messages go to the instance it started, until that instance writes in
  // the topic (recordMsg drops the entry then). A swipe-reply still picks its session. While that start is pending (its queue
  // is still in router.spawns) the message joins the queue and is delivered on register. The entry is dropped only when the
  // instance is gone, and then the message routes as usual.
  const next = m.replyToId === null ? topicNextTarget(router, threadId, m.messageId) : null
  if (next?.kind === 'starting') {
    await spawnFor(router, basename(next.real), next.real, m, m.text, prepared)
    return
  }
  if (next?.kind === 'session') return deliver(router, next.s, m, m.text, prepared)
  // Only a session that can receive: one with a channel, and not closing (a closing one stays listed until its process ends).
  const live = router.registry.list().filter((x) => x.cwd === rec.cwd && x.hasChannel && !router.closing.has(x.key))
  const s = topicSessionFor(router, rec, m, live)
  if (!s) {
    if (router.startWhenNoSession) {
      // The profile that actually starts: the default, or claude when this router does not run its engine (as auto-start).
      const profile = autoStartProfile(router)
      const block = await quotaBlock(router, profile)
      if (block === null) {
        router.audit.event({ event: 'topic_start', reason: 'no live session' })
        // The replied-to text is added when the session gets the message (send), the first prompt included.
        await spawnInTopic(router, rec.cwd, m, m.text, prepared, {}, { profile })
        return
      }
      router.audit.event({ event: 'topic_without_session', reason: block })
      // Mode "keep": the message waits for the quota, with the folder and the rights it would have started with.
      const target: SessionRef = { agent: router.profiles.profiles.get(profile)?.engine ?? 'claude', name: basename(rec.cwd), cwd: rec.cwd, backendSessionId: null, spawnToken: null, key: null, start: { profile, readOnly: false } }
      const row = keepRow(router, m, WAIT_QUOTA, { session: target.name, target })
      if (row) {
        noteQuotaAsked(router)
        return askOwner(router, row, m, `Not started by itself: ${block}.`, { early: true })
      }
      return say(router, `${NO_LIVE_IN_FOLDER_TEXT} (not started by itself: ${block})`, m.messageId, inboundTarget(router, m))
    }
    router.audit.event({ event: 'topic_without_session' })
    return say(router, NO_LIVE_IN_FOLDER_TEXT, m.messageId, inboundTarget(router, m))
  }
  return deliver(router, s, m, m.text, prepared)
}

// `/new [@profile] [text]` in a folder topic: a new session in that folder, with the default profile unless `@name` names
// another one. The text after it is the session's first message; with no text the session starts empty (spawnFor skips an
// empty first message). Every /new drops an earlier entry of the topic, and sets the entry (topicNext) when its queue is
// made: the topic's plain messages go to it until it writes there. The entry is dropped again if the start then fails.
async function startInTopic(router: Router, m: Inbound, threadId: ThreadId, text: string): Promise<void> {
  const rec = topicForThread(router, threadId)
  if (!rec || rec.cwd === null) return say(router, NO_FOLDER_TOPIC_TEXT, m.messageId, inboundTarget(router, m))
  // `@word` is a profile only when the word is a whole profile name (or alias) shape; `@src/app.ts` stays plain text.
  const found = /^@([^\s@]+)(?:\s+([\s\S]*))?$/.exec(text)
  // With no profile of the config's own, an unknown word is plain text too: Claude-only users never see the refusal.
  const mention = found && PROFILE_NAME_RE.test(found[1].toLowerCase()) ? found : null
  const profile = mention ? profileByWord(router.profiles, mention[1]) : null
  if (mention && !profile && hasUserProfiles(router.profiles)) return say(router, `No profile named ${mention[1]}. /profiles lists them.`, m.messageId, inboundTarget(router, m))
  let body = text
  // Without a named profile the start is the one auto-start uses (the default, or claude when its engine is not run here).
  let start: StartChoice = { profile: autoStartProfile(router) }
  if (mention && profile) {
    body = mention[2] ?? ''
    start = { profile: profile.name }
  }
  const queued: { q?: SpawnQueue } = {}
  const onQueued = (q: SpawnQueue) => { queued.q = q; router.topicNext.set(threadId, { real: q.real, q, at: router.clock.now(), after: m.messageId }) }
  const tmuxName = await spawnInTopic(router, rec.cwd, m, body, undefined, { onQueued }, start)
  if (tmuxName === null && queued.q !== undefined && router.topicNext.get(threadId)?.q === queued.q) router.topicNext.delete(threadId)
}

// A new session in a topic's folder, its first message `body` (with the prepared content of a routed message, if any).
// Returns the tmux session name of the start, or null when none was started.
async function spawnInTopic(router: Router, cwd: string, m: Inbound, body: string, prepared?: Prepared, options: SpawnOptions = {}, start: StartChoice = {}): Promise<string | null> {
  const real = router.platform.realpath(cwd)
  if (real === null || !router.platform.isDirectory(real)) {
    await say(router, `Can't start a session here: the folder ${cwd} no longer exists.`, m.messageId, inboundTarget(router, m))
    return null
  }
  return spawnFor(router, basename(real), real, m, body, prepared, start, options)
}

export async function runCommand(router: Router, cmd: string, m: Inbound, now: number, arg = ''): Promise<void> {
  switch (cmd) {
    case 'debug':
      return debugCommand(router, arg, m)
    case 'list':
      // Telegram caps one message at 4096 chars and sendText does not split, so send in chunks.
      for (const chunk of chunkText(formatList(router.registry.list(), now), textLimit(router.chat))) {
        await say(router, chunk, m.messageId)
      }
      return
    case 'help':
    case 'start':
      return say(router, helpText(words(router.chat.capabilities)), m.messageId)
    case 'profiles':
      return say(router, profilesText(router.profiles, await backendStates(router)), m.messageId)
    case 'backends':
      return backendsCommand(router, arg, m, now)
    case 'away':
      router.platform.setAway()
      router.audit.event({ event: 'away', source: 'telegram' })
      return say(router, 'Away mode on: all messages come here.', m.messageId)
    case 'here':
      router.platform.setHere(now)
      router.audit.event({ event: 'here', source: 'telegram' })
      return say(router, 'Muted until you touch the desktop.', m.messageId)
    case 'lock':
      setLocked(router, true, 'telegram')
      router.lockNotified = true
      return say(router, LOCK_TEXT, m.messageId)
    case 'resume':
      return sendResumeList(router, m.messageId)
    case 'oc':
      return sendOcList(router, m.messageId)
    case 'addons':
      return sendAddonMenu(router, m.messageId)
    case 'usage':
      return sendUsage(router, m.messageId)
    case 'pending': {
      const intake = router.intake
      if (!intake?.messages) return say(router, 'The message store is off, so no message waits.', m.messageId)
      // The command's own row is open while it runs: it is not a message that waits.
      const own = intake.rowOf(m.intakeKeys ?? [])
      return say(router, pendingText(intake.messages.open().filter((r) => r.id !== own), router.clock.now()), m.messageId)
    }
    case 'model':
      return modelCommand(router, arg, m)
    case 'silent':
      return say(router, SILENT_IN_GENERAL_TEXT, m.messageId)
    case 'close':
      return closeInGeneral(router, m, arg)
    case 'keepwarm':
      return keepwarmInGeneral(router, m, arg)
  }
}

// `/resume` (also `/resume@bot`) in a folder topic: the picker of that folder's sessions, sent into the topic.
function isResumeCommand(text: string): boolean {
  const c = parseCommandWord(text)
  return c !== null && c.word.toLowerCase() === 'resume'
}

async function resumeInTopic(router: Router, m: Inbound, threadId: ThreadId): Promise<void> {
  const rec = topicForThread(router, threadId)
  if (!rec || rec.cwd === null) return say(router, NO_FOLDER_TOPIC_TEXT, m.messageId, inboundTarget(router, m))
  return sendResumeList(router, m.messageId, { cwd: rec.cwd, to: inboundTarget(router, m) })
}

// `/oc` (also `/oc@bot`) in a folder topic: the desk sessions of that folder, with the picker sent into the topic.
function isOcCommand(text: string): boolean {
  const c = parseCommandWord(text)
  return c !== null && c.word.toLowerCase() === 'oc'
}

async function ocInTopic(router: Router, m: Inbound, threadId: ThreadId): Promise<void> {
  const rec = topicForThread(router, threadId)
  if (!rec || rec.cwd === null) return say(router, NO_FOLDER_TOPIC_TEXT, m.messageId, inboundTarget(router, m))
  return sendOcList(router, m.messageId, { cwd: rec.cwd, to: inboundTarget(router, m) })
}

// What a session command (/close, /keepwarm) acts on: `word` is the command word for the texts ("Reply /word ..."), `act`
// the phrase in the topic text ("to close"). `byName`: the arg may name a session (/close <name>); /keepwarm takes a length.
type CommandTarget = { word: string; act: string; byName: boolean }
const CLOSE_TARGET: CommandTarget = { word: 'close', act: 'close', byName: true }
const KEEPWARM_TARGET: CommandTarget = { word: 'keepwarm', act: 'keep warm', byName: false }
type Picked = { kind: 'session'; s: Session } | { kind: 'say'; text: string }

// `/close [name]` in a folder topic: the arg is the name of a live session of that folder. Null for any other text.
function parseCloseArg(text: string): string | null {
  const c = parseCommandWord(text)
  return c && c.word.toLowerCase() === 'close' ? c.arg : null
}

// The session a command means in a folder topic: the topic's session, or the one named (name '' for none). Live sessions
// of this folder only. A bare command (no reply) picks the session a `/new` started here, as the topic's plain messages do.
function pickInTopic(router: Router, m: Inbound, threadId: ThreadId, name: string, target: CommandTarget): Picked {
  const rec = topicForThread(router, threadId)
  const next = name === '' && m.replyToId === null ? topicNextTarget(router, threadId, m.messageId) : null
  if (next?.kind === 'starting') return { kind: 'say', text: `${basename(next.real)} is still starting; try again in a moment.` }
  if (next?.kind === 'session') return { kind: 'session', s: next.s }
  const live = rec?.cwd == null ? [] : router.registry.list().filter((s) => s.cwd === rec.cwd)
  if (!rec || live.length === 0) return { kind: 'say', text: `No live session in this topic to ${target.act}.` }
  const picked = name === '' ? topicSessionFor(router, rec, m, live) : (live.find((s) => s.name === name) ?? null)
  if (picked === null) return { kind: 'say', text: `No live session named "${name}" in this topic.` }
  return { kind: 'session', s: picked }
}

// The session a command means in General or a DM. Target order: the session of the message it replies to, then the name
// given, else none (the live sessions are listed).
function pickInGeneral(router: Router, m: Inbound, name: string, target: CommandTarget): Picked {
  const live = router.registry.list()
  const ref = m.replyToId !== null ? resolveMsgRef(router.msgMap.get(m.replyToId), live) : null
  if (ref?.status === 'dead') return { kind: 'say', text: `${ref.name} is no longer running.` }
  let picked: Session | undefined = ref?.status === 'live' ? ref.session : undefined
  if (!picked && name !== '') {
    picked = live.find((s) => s.name === name) ?? mostRecentInProject(live, name)
    if (!picked) return { kind: 'say', text: `No session named "${name}". ${liveSummary(live)}` }
  }
  if (!picked) {
    const named = target.byName ? `, or /${target.word} <name>` : ''
    return { kind: 'say', text: `Which session? Reply /${target.word} to one of its messages, send it in the session's topic${named}. ${liveSummary(live)}` }
  }
  return { kind: 'session', s: picked }
}

// `/close` in a folder topic (no reply needed): the topic's session, or the one named.
async function closeInTopic(router: Router, m: Inbound, threadId: ThreadId, arg: string): Promise<void> {
  const picked = pickInTopic(router, m, threadId, arg, CLOSE_TARGET)
  if (picked.kind === 'say') return say(router, picked.text, m.messageId, inboundTarget(router, m))
  return closeRequested(router, picked.s, m)
}

// `/close` in General or a DM (see pickInGeneral). A bare /close closes nothing and lists the live sessions.
async function closeInGeneral(router: Router, m: Inbound, arg: string): Promise<void> {
  const picked = pickInGeneral(router, m, arg, CLOSE_TARGET)
  if (picked.kind === 'say') return say(router, picked.text, m.messageId, inboundTarget(router, m))
  return closeRequested(router, picked.s, m)
}

// Closes a session on request. closeSession posts the session's own notice; this answers only when nothing could be closed.
async function closeRequested(router: Router, s: Session, m: Inbound): Promise<void> {
  router.audit.event({ event: 'close_command', session: s.name })
  const ok = await closeSession(router, s, 'request')
  if (!ok) return say(router, `Couldn't close ${s.name}: it is already closing, or the router doesn't know its process.`, m.messageId, inboundTarget(router, m))
}

// `/keepwarm [length|status]` (also `/keepwarm@bot`). Null for any other text.
function parseKeepwarmArg(text: string): string | null {
  const c = parseCommandWord(text)
  return c && c.word.toLowerCase() === 'keepwarm' ? c.arg : null
}

// `/keepwarm` in a folder topic: the topic's session (or the one a bare /new started), the length or status sent to it.
async function keepwarmInTopic(router: Router, m: Inbound, threadId: ThreadId, arg: string): Promise<void> {
  const picked = pickInTopic(router, m, threadId, '', KEEPWARM_TARGET)
  if (picked.kind === 'say') return say(router, picked.text, m.messageId, inboundTarget(router, m))
  return keepwarmRequested(router, picked.s, arg, m)
}

// `/keepwarm` in General or a DM: the session of the replied-to message. A bare one lists the live sessions.
async function keepwarmInGeneral(router: Router, m: Inbound, arg: string): Promise<void> {
  const picked = pickInGeneral(router, m, '', KEEPWARM_TARGET)
  if (picked.kind === 'say') return say(router, picked.text, m.messageId, inboundTarget(router, m))
  return keepwarmRequested(router, picked.s, arg, m)
}

// Sends the keep-warm length (or status) to the session's terminal and says what came back. Refused for a session that is
// not claude, has no terminal the router knows, or is mid-turn.
async function keepwarmRequested(router: Router, s: Session, arg: string, m: Inbound): Promise<void> {
  const to = inboundTarget(router, m)
  const cmd = parseKeepwarmCommand(arg)
  if (cmd.kind === 'refuse') return sayMustSee(router, cmd.text, m.messageId, to)
  const tmux = router.tmuxBySession.get(s.key)
  if (s.agent !== 'claude') return say(router, `${s.name} is not a Claude session, so keep-warm does not apply.`, m.messageId, to)
  if (tmux === undefined) return say(router, `${s.name} is not in a terminal stolik can reach, so keep-warm cannot be set.`, m.messageId, to)
  if (s.inTurn) return say(router, `${s.name} is mid-turn; try again when it is idle.`, m.messageId, to)
  const typed = cmd.kind === 'status' ? 'status' : cmd.length
  router.audit.event({ event: 'keepwarm_command', session: s.name, command: typed })
  const outcome = await router.sendKeepwarm(tmux, s.cwd, s.backendSessionId, `/keepwarm ${typed}`).catch((error: unknown): KeepwarmOutcome => ({ kind: 'failed', error: String(error) }))
  return say(router, keepwarmText(s.name, outcome), m.messageId, to)
}

// The reply to a keep-warm command: the session's answer labelled with its name, or one plain sentence for the rest.
function keepwarmText(name: string, o: KeepwarmOutcome): string {
  switch (o.kind) {
    case 'answered': return `[${name}] ${o.text}`
    case 'no-answer': return `${name} did not answer.`
    case 'refused':
      if (o.reason === 'no-prompt') return `${name} has no prompt yet, so the command was not sent; try again in a moment.`
      if (o.reason === 'unsent-text') return "The session's input box has unsent text, so I typed nothing. Send or clear it at the terminal, then try again."
      if (o.reason === 'copy-mode') return 'Someone is scrolling in that terminal, so I typed nothing. Leave scroll mode there and try again.'
      if (o.reason === 'prompt-changed') return "The prompt changed while I was typing, so I did not press Enter. The command may still be in the input box: clear it at the terminal before trying again."
      return `${name}'s terminal did not take the text, so the command was not sent.`
    case 'failed': return `Couldn't reach ${name}'s terminal.`
  }
}

const SILENT_IN_GENERAL_TEXT = '/silent works inside a folder topic: it mutes that folder\'s topic. Send it in the topic.'

// `/silent` in a folder topic (spec 24 §4): mutes the folder's default-level sends; critical ones still ping. The ack is
// itself silent; a refusal (bad or too long duration) is an ordinary reply.
function silentInTopic(router: Router, m: Inbound, threadId: ThreadId, cmd: SilentCommand): Promise<void> {
  const to = inboundTarget(router, m)
  const topic = topicForThread(router, threadId)
  if (!topic || topic.cwd === null) return say(router, 'This topic has no folder, so /silent has nothing to mute.', m.messageId, to)
  const cwd = topic.cwd
  switch (cmd.kind) {
    case 'refuse':
      return say(router, cmd.reason, m.messageId, to)
    case 'status':
      return sayStatus(router, muteStatusText(muteOf(router, cwd)), m.messageId, to)
    case 'off':
      setMute(router, cwd, undefined)
      return sayStatus(router, UNMUTED_TEXT, m.messageId, to)
    case 'on':
      setMute(router, cwd, null)
      return sayStatus(router, muteAckText(null), m.messageId, to)
    case 'for': {
      const until = router.clock.now() + cmd.ms
      setMute(router, cwd, until)
      return sayStatus(router, muteAckText(until), m.messageId, to)
    }
  }
}

// `/model`: shows the model new bot-started sessions get and where it comes from. `/model <name>` saves it for new
// starts (running sessions keep theirs); `/model default` clears the bot's setting, so the config value or Claude
// Code's default applies again.
function modelCommand(router: Router, arg: string, m: Inbound): Promise<void> {
  const reply = (text: string) => say(router, text, m.messageId, inboundTarget(router, m))
  if (arg === '') {
    const { model, source } = effectiveModel(router)
    if (source === 'bot') return reply(`New sessions start with --model ${model} (set with /model).`)
    if (source === 'config') return reply(`New sessions start with --model ${model} (from config claudeModel).`)
    return reply("New sessions use Claude Code's default model (no --model). Set one with /model <name>.")
  }
  if (arg.toLowerCase() === 'default') {
    router.store.setDefaultModel(null)
    const { model } = effectiveModel(router)
    if (model === null) return reply("Cleared the /model setting. New sessions use Claude Code's default model (no --model).")
    return reply(`Cleared the /model setting. New sessions start with --model ${model} (from config claudeModel).`)
  }
  if (!MODEL_RE.test(arg)) {
    return reply(`Not a model name: ${arg}. Use letters, digits, dots, colons, brackets or dashes, not starting with a dash (for example sonnet).`)
  }
  router.store.setDefaultModel(arg)
  return reply(`New sessions will start with --model ${arg}. Running sessions keep their model.`)
}

// An edit the session can take: the new text as a correction, with the edited message's number in the body and in meta
// edit_of. Each edit is delivered as it comes (no throttle). Without a live session for the original, or without text
// (a media-only edit), the owner is told once.
async function handleEdit(router: Router, m: Inbound): Promise<void> {
  // Mode "keep": the message store knows the original, also after a restart.
  const intake = router.intake
  const id = intake?.keeps ? intake.rowOf(m.intakeKeys ?? []) : null
  const edit = id === null || id === undefined ? null : intake?.messages.get(id) ?? null
  if (edit && edit.kind === 'edit' && m.text.trim() !== '') return applyEdit(router, edit, m)
  const entry = m.text.trim() === '' ? undefined : router.deliveredTo.get(m.messageId)
  const ref = entry ? resolveMsgRef(entry, deliverable(router)) : null
  if (ref?.status === 'live') return sendCorrection(router, ref.session, m)
  if (router.noticedEdits.has(m.messageId)) return
  router.noticedEdits.add(m.messageId)
  if (router.noticedEdits.size > 1000) router.noticedEdits.delete(router.noticedEdits.values().next().value as MessageId)
  return say(router, "This edit can't be delivered (its session is gone). Send it again as a new message.", m.messageId, inboundTarget(router, m))
}

// The new text goes to the session as a correction of the message it got.
async function sendCorrection(router: Router, s: Session, m: Inbound): Promise<void> {
  const num = wireNum(m.messageId)
  const body = `[correction: the owner edited message #${num}; new text below, it replaces the old one]\n${m.text}`
  const p = await prepare(router, { ...m, kind: 'text', replyToId: null, replyToText: null, replyQuoted: false }, body)
  if (!p) return
  p.meta.edit_of = num
  await send(router, s, { ...m, kind: 'text', replyToId: null, replyToText: null, replyQuoted: false }, p)
}

// Whether the owner sent this edit on as a new message (the button under "The session that got this message has ended").
function sentOnAsNew(router: Router, m: Inbound): boolean {
  const intake = router.intake
  if (!intake?.keeps) return false
  const id = intake.rowOf(m.intakeKeys ?? [])
  const row = id === null ? null : intake.messages.get(id)
  // Only an edit that was asked about as one whose session has ended. An edit that waited for another reason (it came in
  // while locked) and was sent on is still an edit.
  return row !== null && row.kind === 'edit' && row.lateOk && intake.messages.waits(row.id).some((w) => w.reason === 'needs-choice')
}

// What the session is to get after an edit, from what it was to get before. The body is the old text, or the old text
// without a prefix the routing took off ("to name: "), and a voice note has its transcript after the first line. Null when
// the new body cannot be told from these: nothing is guessed.
export function editedBody(oldText: string, newText: string, body: string): string | null {
  if (oldText === '') return null
  if (body === oldText) return newText
  if (body !== '' && oldText.endsWith(body)) {
    const prefix = oldText.slice(0, oldText.length - body.length)
    return newText.startsWith(prefix) ? newText.slice(prefix.length) : null
  }
  const line = body.indexOf('\n')
  if (line === -1) return null
  const head = editedBody(oldText, newText, body.slice(0, line))
  return head === null ? null : head + body.slice(line)
}

const EDIT_ENDED = 'The session that got this message has ended.'
const EDIT_NOT_APPLIED = 'The message this edit is for is already on its way, so the edit was not put into it.'
// The waits in which a message has no copy outside its row, so an edit can change it there.
// A message of a start (it waits for it, or the start failed) is not among them: its text was changed to what the session
// gets, so the prefix the routing took off is not known any more.
// One that waits for the lock has its own branch in applyEdit.
const EDITABLE: ReadonlySet<WaitReason> = new Set<WaitReason>(['not-connected', 'backend-down', 'held', 'rate-limit', 'quota', 'transcription-failed', 'download-failed'])

// Mode "keep": an edit, by the row of its original.
//  - The original still waits: its text is replaced in place, in one write, and the session gets the new text once. A
//    transcript and files stay; only the owner's text changes.
//  - The original was handed over: the correction goes to the session of that row, found as a kept message's session is.
//  - That session is gone, the original is not known, or the edit cannot be put into the message: the owner is asked, with
//    Send as a new message / Drop.
export async function applyEdit(router: Router, edit: InboxRow, m: Inbound): Promise<void> {
  const messages = router.intake?.messages
  if (!messages) return
  const now = router.clock.now()
  const orig = edit.messageId === null ? null : messages.byMessage(edit.chatId, edit.messageId)
  if (orig) messages.patch(edit.id, { editOf: orig.id }, now)
  let why = EDIT_ENDED
  // The mark of an edit that came in during a lock goes with its text.
  const mark = lockMarked([m, orig?.payload]) ? { lockedIn: true as const } : {}
  if (orig && orig.state === 'waiting' && orig.reason === 'locked' && 'text' in orig.payload) {
    // The owner is asked about this message. A question that shows the old text is no way to send the new one: its tap is
    // checked against what it showed, and the owner is asked again (onLateCallback).
    messages.patch(orig.id, { payload: { ...orig.payload, text: m.text, ...mark } }, now)
    return settle(router, m, 'command', { reason: 'edit applied' })
  } else if (orig && orig.state === 'waiting' && orig.reason !== null && 'text' in orig.payload) {
    const old = orig.payload.text
    const editable = EDITABLE.has(orig.reason) && orig.spawnToken === null
    const body = editable && orig.prepared !== null ? editedBody(old, m.text, orig.prepared.body) : null
    if (editable && (orig.prepared === null || body !== null)) {
      messages.patch(orig.id, {
        payload: { ...orig.payload, text: m.text, ...mark },
        ...(orig.prepared !== null && body !== null ? { prepared: { ...orig.prepared, body } } : {}),
      }, now)
      // A hold keeps its own copy of what the session gets.
      const hold = router.holds.get(m.messageId)
      if (hold && body !== null) hold.p = { ...hold.p, body }
      return settle(router, m, 'command', { reason: 'edit applied' })
    }
    why = EDIT_NOT_APPLIED
  } else if (orig && orig.state === 'handed' && orig.target !== null) {
    const s = findSession(router, orig.target)
    // Only to a session that can take it now: a correction is not kept, so one that would wait is asked about instead.
    if (s && rightsFit(s, orig.target) && canReceiveNow(router, s)) return sendCorrection(router, s, m)
  } else if (orig && !['handed', 'refused', 'expired', 'dropped', 'done', 'merged'].includes(orig.state)) {
    why = EDIT_NOT_APPLIED
  }
  // The text is kept with the wait, for the sweep that asks again when this question cannot be sent (askAgain).
  const row = keepRow(router, m, WAIT_CHOICE, { detail: why })
  if (row) return askOwner(router, row, m, why, { label: 'Send as a new message' })
  return say(router, "This edit can't be delivered (its session is gone). Send it again as a new message.", m.messageId, inboundTarget(router, m))
}
