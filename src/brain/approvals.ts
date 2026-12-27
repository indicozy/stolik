// Tool approvals and approval reminders: verdict parsing, the owner check, the TTL and the prompt text. No I/O.
import { MINUTE, cutAt, redact } from './common.ts'
import { measureOf, type Fit } from './chat-layout.ts'

export const PERMISSION_TTL_MS = 30 * MINUTE
export const TG_PERMISSION_EXPAND_LIMIT = 3500
export const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

// ---------- permissions ----------

export type PermissionDetails = { tool_name: string; description: string; input_preview: string }

// The owner is the one private chat the router serves: its Telegram user id equals the chat id.
export function isOwnerUser(fromId: string | undefined, ownerId: string): boolean {
  return fromId !== undefined && fromId !== '' && fromId === ownerId
}

// Label put on a permission prompt after a button tap or a text verdict. It says what was sent, not what
// happened: Claude Code sends no acknowledgement, and the terminal may have answered first.
export function verdictLabel(behavior: 'allow' | 'deny'): string {
  return behavior === 'allow' ? 'Sent: allow' : 'Sent: deny'
}

export function permissionVerdict(text: string): { requestId: string; behavior: 'allow' | 'deny' } | null {
  const m = PERMISSION_REPLY_RE.exec(text)
  if (!m) return null
  return { requestId: m[2].toLowerCase(), behavior: m[1].toLowerCase().startsWith('y') ? 'allow' : 'deny' }
}

export function parseCallbackData(data: string): { behavior: 'allow' | 'deny' | 'more'; requestId: string } | null {
  const m = /^perm:(allow|deny|more):([a-km-z]{5})$/.exec(data)
  if (!m) return null
  return { behavior: m[1] as 'allow' | 'deny' | 'more', requestId: m[2] }
}

// True once a tool permission has passed its TTL. Expired prompts are edited to APPROVAL_EXPIRED_TEXT and dropped.
export function permissionExpired(p: { createdAt: number }, now: number, ttlMs: number = PERMISSION_TTL_MS): boolean {
  return now - p.createdAt > ttlMs
}

// Approval reminders (design §4.7). One reply to the prompt, once half of the TTL has passed and the prompt is
// still open. Applies to tool permissions (PERMISSION_TTL_MS) and to AskUserQuestion / plan asks (their own TTL).
// Never due after expiry; `reminded` is set by the caller once the reminder is sent.
export function approvalReminderDue(
  p: { createdAt: number; reminded: boolean },
  now: number,
  ttlMs: number = PERMISSION_TTL_MS,
): boolean {
  if (p.reminded) return false
  const elapsed = now - p.createdAt
  return elapsed >= ttlMs / 2 && elapsed <= ttlMs
}

// Minutes left are rounded up, so the reminder never claims less time than there is.
export function approvalReminderText(remainingMs: number): string {
  return `⏰ Still waiting for your answer (expires in ${Math.max(1, Math.ceil(remainingMs / MINUTE))} min).`
}

// Note added to a prompt when it expires unanswered.
export const APPROVAL_EXPIRED_TEXT = '⌛ Expired. Answer at the desk or /resume.'
// Note added to every open prompt when the router stops (its buttons go with it).
export const BRIDGE_RESTART_TEXT = 'Bridge restarted, answer at the desk.'

export const PERMISSION_DESC_LIMIT = 300
export const PERMISSION_INPUT_LIMIT = 600
export const PERMISSION_INPUT_MORE = '… (truncated, tap See more)'
export const PERMISSION_REDACTED_NOTE =
  "⚠️ Part of this input was hidden because it looks like a secret. Approve it at the desk if it's expected."
export const PERMISSION_REDACTED_REFUSAL = "Can't allow this one from Telegram — part of it was hidden. Approve at the desk."
// Shown when the expanded text is still cut: the whole input is not in the chat, so it is approved at the desk.
export const PERMISSION_CUT_NOTE = 'Too long to approve from the chat. Approve at the desk.'
export const PERMISSION_CUT_REFUSAL = 'Too long to allow from Telegram. Approve at the desk.'
export const PERMISSION_MORE_REFUSAL = 'Tap See more first to read the full input.'

// Pretty-prints JSON tool input; anything that does not parse is returned unchanged.
function prettyInput(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

// Compact prompt sent with the Allow / Deny / See more buttons. Shows the real tool input, not just
// the model-written description, so the user can see what they are allowing.
// Redaction runs before any truncation: a secret cut in half would no longer match the patterns.
// The input is redacted both before and after pretty-printing, since JSON parsing can decode escapes
// (e.g. g for "g") that would otherwise hide a literal token from the first pass.
function safeInput(raw: string, secrets: readonly string[]): string {
  return redact(prettyInput(redact(raw, secrets)), secrets)
}

// The text the chat measures against: the chat's limit and its measure, as the chat sends it. Plain text; the
// measure is the chat's own when it has one (a platform that counts escaped characters), the length otherwise.
export const TG_FIT: Fit = { max: 4096, format: 'plain' }
export function chatFit(chat: { readonly capabilities: { readonly text: { readonly maxChars: number; readonly measure?: Fit['measure'] } } }): Fit {
  const t = chat.capabilities.text
  return { max: t.maxChars, format: 'plain', ...(t.measure ? { measure: t.measure } : {}) }
}

// The sender cuts a field before it reaches the router. A cut shows as an elision marker, a trailing ellipsis
// (JSON closers may follow it) or an unserializable value; any of them, in the description or the input, is a cut.
const SENDER_ELIDED_RE = /⋯ \d+ code points elided ⋯/
const SENDER_TRAILING_RE = /…[\s"}\]]*$/
export function cutBySender(raw: string): boolean {
  return SENDER_ELIDED_RE.test(raw) || SENDER_TRAILING_RE.test(raw) || raw.includes('(value unserializable)')
}

// The sender already redacted a secret in the description or the input.
export function senderRedacted(raw: string): boolean {
  return raw.includes('[REDACTED]')
}

// The longest prefix of `body` (whole code points) that, followed by '…' and `tail`, measures within `cap`.
// A body that fits with its tail is returned with the tail and no '…'.
export function capWithTail(body: string, tail: string, fit: Fit, cap: number): string {
  if (measureOf(body + tail, fit) <= cap) return body + tail
  const chars = Array.from(body)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measureOf(chars.slice(0, mid).join('') + '…' + tail, fit) <= cap) lo = mid
    else hi = mid - 1
  }
  return chars.slice(0, lo).join('') + '…' + tail
}

// True when the first view shows the whole description and input, so Allow is offered without See more.
// `text` is the first view as sent (label and notes included); it must measure within the chat's fit.
export function firstViewComplete(d: PermissionDetails, secrets: readonly string[], fit: Fit, text: string): boolean {
  if (cutBySender(d.description) || cutBySender(d.input_preview)) return false
  if (redact(d.description, secrets).length > PERMISSION_DESC_LIMIT) return false
  if (safeInput(d.input_preview, secrets).length > PERMISSION_INPUT_LIMIT) return false
  return measureOf(text, fit) <= fit.max
}

// True when redaction changes the description or the input (either pass), or the sender already redacted one.
// Computed once when the request arrives. A redacted request can only be denied from Telegram: part of what the
// user would approve is hidden.
export function permissionRedacted(d: PermissionDetails, secrets: readonly string[] = []): boolean {
  if (senderRedacted(d.description) || senderRedacted(d.input_preview)) return true
  if (redact(d.description, secrets) !== d.description) return true
  const once = redact(d.input_preview, secrets)
  if (once !== d.input_preview) return true
  const pretty = prettyInput(once)
  return redact(pretty, secrets) !== pretty
}

// What the owner has been shown of a prompt: `shown` when the full text is on screen, `expanded` once See more was tapped.
export type PermissionView = { redacted: boolean; shown: boolean; expanded: boolean }

// Why a verdict must not be applied from Telegram, or null when it may be. Only allow is ever refused, and only
// while the full text was never shown (or the request is redacted).
export function permissionRefusal(behavior: 'allow' | 'deny', view: PermissionView): string | null {
  if (behavior === 'deny') return null
  if (view.redacted) return PERMISSION_REDACTED_REFUSAL
  if (view.shown) return null
  return view.expanded ? PERMISSION_CUT_REFUSAL : PERMISSION_MORE_REFUSAL
}

export type PermButton = { text: string; data: string }

// The inline keyboard for a permission prompt. Allow needs the full text on screen (`full`); a redacted request never gets it.
export function permissionButtons(requestId: string, opts: { withMore: boolean; redacted: boolean; full: boolean }): PermButton[] {
  const buttons: PermButton[] = []
  if (opts.withMore) buttons.push({ text: 'See more', data: `perm:more:${requestId}` })
  if (opts.full && !opts.redacted) buttons.push({ text: '✅ Allow', data: `perm:allow:${requestId}` })
  buttons.push({ text: '❌ Deny', data: `perm:deny:${requestId}` })
  return buttons
}

export function permissionPromptText(
  sessionName: string,
  d: PermissionDetails,
  secrets: readonly string[] = [],
  redacted = false,
): string {
  const descClean = redact(d.description, secrets)
  const desc = descClean.length > PERMISSION_DESC_LIMIT ? cutAt(descClean, PERMISSION_DESC_LIMIT) + '…' : descClean
  let input = safeInput(d.input_preview, secrets)
  if (input.length > PERMISSION_INPUT_LIMIT) input = cutAt(input, PERMISSION_INPUT_LIMIT) + PERMISSION_INPUT_MORE
  const body = `🔐 [${sessionName}] ${d.tool_name}\n${desc}\n\ninput:\n${input}`
  return redacted ? `${body}\n\n${PERMISSION_REDACTED_NOTE}` : body
}

function expandedBody(d: PermissionDetails, secrets: readonly string[]): string {
  return redact(
    `🔐 Permission: ${d.tool_name}\n\ndescription: ${d.description}\ninput:\n${safeInput(d.input_preview, secrets)}`,
    secrets,
  )
}

// The expanded text is cut to this many measured characters at most: the chat's limit and the expand limit.
function expandCap(fit: Fit): number {
  return Math.min(TG_PERMISSION_EXPAND_LIMIT, fit.max)
}

// True when the expanded text shows everything: it measures within the chat's fit and the sender did not cut.
export function expandedViewComplete(d: PermissionDetails, secrets: readonly string[] = [], fit: Fit = TG_FIT): boolean {
  if (cutBySender(d.description) || cutBySender(d.input_preview)) return false
  return measureOf(expandedBody(d, secrets), fit) <= expandCap(fit)
}

// The expanded text stays within the chat's fit and the expand limit. The approve-at-the-desk line and the redacted
// note, when either applies, stay at the end (the redacted note last); the body is cut to leave room for them.
export function expandedPermissionText(d: PermissionDetails, secrets: readonly string[] = [], redacted = false, fit: Fit = TG_FIT): string {
  const text = expandedBody(d, secrets)
  const complete = expandedViewComplete(d, secrets, fit)
  if (complete && !redacted) return text
  const tail = (complete ? '' : `\n\n${PERMISSION_CUT_NOTE}`) + (redacted ? `\n\n${PERMISSION_REDACTED_NOTE}` : '')
  return capWithTail(text, tail, fit, expandCap(fit))
}
