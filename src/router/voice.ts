// Router side of voice messages (plan 3.2, design §4.12): the transcript comes from the voice addon when one is on (else
// the built-in whisper worker, as before) and is echoed as it came out. No text filter runs (voice cleanup is off since
// 2026-12-08), so there is one version and no toggle. The echo's text is then routed like typed text (deliver.ts, inbound.ts).
import type { ButtonPress, Inbound } from '../brain/chat-types.ts'
import type { MessageId } from '../brain/chat-types.ts'
import { echoRows, echoText, type Shown, type VoiceEcho } from './voice-echo.ts'
import { inboundTarget } from './topics.ts'
import type { Router } from './core.ts'
import { keepShown } from './buttons.ts'

// The echoes of this router's voice messages, by the voice message id, so an old echo's callback can be answered. In
// memory: after a restart an old callback says it expired.
const ECHO_MAX = 200
const echoes = new WeakMap<Router, Map<MessageId, VoiceEcho>>()

function echoMap(router: Router): Map<MessageId, VoiceEcho> {
  let m = echoes.get(router)
  if (!m) {
    m = new Map()
    echoes.set(router, m)
  }
  return m
}

// The transcript of a voice file. Null when there is no speech. Throws when transcription fails. The raw transcript is the
// only version: `clean` is the same text, so the echo has no toggle and the session gets the raw transcript.
export async function transcribeVoice(router: Router, m: Inbound, path: string): Promise<VoiceEcho | null> {
  const media = router.addons ? await router.addons.media({ kind: 'voice', size: m.fileSize ?? 0, mime: 'audio/ogg', path }) : null
  const raw = ((media ? media.text : await router.ml.transcribe(path)) ?? '').trim()
  if (raw === '') return null
  return { raw, clean: raw, unpolished: false }
}

// The raw transcript of a voice message this router echoed, or null (not echoed, or forgotten). Prefixes are read from it.
export function voiceRawTranscript(router: Router, messageId: MessageId): string | null {
  return echoMap(router).get(messageId)?.raw ?? null
}

// Sends the echo (with its toggle when the two versions differ) and remembers it for the toggle.
export async function sendVoiceEcho(router: Router, m: Inbound, echo: VoiceEcho): Promise<void> {
  const map = echoMap(router)
  if (map.size >= ECHO_MAX) map.delete(map.keys().next().value as MessageId)
  map.set(m.messageId, echo)
  const rows = echoRows(m.messageId, echo, 'clean')
  const to = inboundTarget(router, m)
  const id = await router.chat.sendText(echoText(echo, 'clean'), { replyTo: m.messageId, rows, ...to }).catch(() => null)
  // Config `buttons` "durable": an echo with a toggle can be read from the message store for ECHO_KEEP_MS (storedEcho), so
  // its keyboard is kept at a start for that long. The row only says where the keyboard is.
  if (id !== null && rows.length > 0) {
    keepShown(router, 'echo', `${m.chat.id}|${String(m.messageId)}`, { voice: String(m.messageId) }, rows.flat().map((b) => ({ label: b.text, data: b.data ?? '' })), ECHO_KEEP_MS, ECHO_MAX, { messageId: id, dm: to.dm === true })
  }
}

// How long the echo of a voice message can be shown again from the message store.
export const ECHO_KEEP_MS = 7 * 24 * 60 * 60 * 1000

// Config `buttons` "durable": the echo of a voice message of an earlier run, from the transcript its inbox row keeps, for
// 7 days. Only a voice message of this chat that has a transcript.
function storedEcho(router: Router, cb: ButtonPress, messageId: MessageId): VoiceEcho | null {
  const messages = router.buttonRows
  if (!messages) return null
  try {
    const row = messages.byMessage(cb.chat.id, messageId)
    if (!row || row.transcriptRaw === null || row.transcriptRaw === '') return null
    if (router.clock.now() - row.receivedAt > ECHO_KEEP_MS) return null
    return { raw: row.transcriptRaw, clean: row.transcriptRaw, unpolished: false }
  } catch {
    return null
  }
}

// The raw / clean toggle on an echo: edits the echo to show the other version and its button. `c.messageId` is the voice
// message's id, as the echo's button carried it (see echoRows).
export async function onVoiceCallback(router: Router, cb: ButtonPress, c: { messageId: MessageId; show: Shown }): Promise<void> {
  const answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  const echo = echoMap(router).get(c.messageId) ?? storedEcho(router, cb, c.messageId)
  if (!echo || cb.message === null) return answer('Expired.')
  await router.chat.editRows(cb.message, echoText(echo, c.show), echoRows(c.messageId, echo, c.show)).catch(() => {})
  return answer()
}
