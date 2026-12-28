// The text of the Status button: a popup (Telegram answerCallbackQuery with show_alert) that says what a session is doing now,
// how many helpers it has and its newest answer. Every read fails soft (a line that cannot be read is left out), and nothing
// here changes the session: the busy flag is read raw (s.inTurn), never through turnBusy, which would clear a stale one.
import { join } from 'node:path'
import { type Session } from '../brain/sessions.ts'
import { redact } from '../brain/common.ts'
import { latestTranscriptMtime, transcriptPath } from '../adapters/transcripts.ts'
import { activityLine, clip, fmtDur, listSubagents, parseTranscriptTail, readTranscriptTail, TAIL_BYTES } from '../addons/workers/report.ts'
import type { Router } from './core.ts'

// Telegram's limit for the text of a callback answer, in UTF-16 units. The whole text stays within it.
export const STATUS_MAX = 200
// A session quiet for longer than this shows how long it has been quiet while it is busy.
const QUIET_MS = 5 * 60_000
const NOW_MAX = 70
const LAST_LABEL = 'Last: '
// A Last line with less room than this is left out.
const LAST_MIN = 20

// Everything the status says about a session, as the owner reads it. `now` is the router clock.
export function buildStatusText(router: Router, s: Session, now: number): string {
  const path = safe(() => transcriptPath(router.home, s.cwd, s.backendSessionId))
  // A backend with a turn feed (opencode) says busy itself; any other session is busy while its turn flag is set.
  const backend = router.agentFor(s.key)
  const feed = s.agent !== 'claude' && backend.activity ? backend.activity(s.key) : undefined
  const busy = feed !== undefined ? feed?.busy === true : s.inTurn
  const last = Math.max(s.lastActive, s.lastSentAt, safe(() => (path === null ? null : latestTranscriptMtime(router.home, s.cwd, s.backendSessionId))) ?? 0)
  const helpers = path === null ? 0 : (safe(() => listSubagents(join(path.replace(/\.jsonl$/, ''), 'subagents'), now, router.secrets)) ?? []).length

  const lines = [stateLine(router, s, now, busy, last, helpers)]
  if (busy) {
    const doing = safe(() => (path === null ? '' : activityLine(true, parseTranscriptTail(readTranscriptTail(path, TAIL_BYTES), router.secrets))))
    if (doing) lines.push(`Now: ${clip(redact(doing, router.secrets), NOW_MAX)}`)
  }
  const head = redact(lines.join('\n'), router.secrets)
  // The newest answer of the session takes the room that is left. It is redacted before it is cut.
  const room = STATUS_MAX - head.length - 1 - LAST_LABEL.length
  const latest = s.history.filter((m) => m.dir === 'agent').at(-1)
  if (latest === undefined || room < LAST_MIN) return head
  return `${head}\n${LAST_LABEL}${clip(redact(latest.text, router.secrets), room)}`
}

// The first state that holds: closing, waiting for the owner, busy, helpers only, idle. The helpers count follows every
// state but the helpers-only one, which names them itself.
function stateLine(router: Router, s: Session, now: number, busy: boolean, last: number, helpers: number): string {
  const count = helpers === 0 ? '' : helpers === 1 ? ' · 1 helper' : ` · ${helpers} helpers`
  if (router.closing.has(s.key)) return `🚪 Closing${count}`
  if ([...router.pending.values(), ...router.asks.values()].some((x) => x.session.key === s.key)) return `✋ Waiting for your answer${count}`
  if (busy) {
    const quiet = now - last > QUIET_MS ? ` (quiet for ${fmtDur(now - last)})` : ''
    return `🛠 Working for ${fmtDur(now - s.turnStart)}${quiet}${count}`
  }
  if (helpers === 1) return '🛠 1 helper is working'
  if (helpers > 1) return `🛠 ${helpers} helpers are working`
  return `💤 Idle for ${fmtDur(now - last)}`
}

// A read that throws gives null: the line it feeds is left out.
function safe<T>(fn: () => T): T | null {
  try {
    return fn()
  } catch {
    return null
  }
}
