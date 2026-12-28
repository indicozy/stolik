// The text of the Status button: what a session is doing now, its helpers and its latest messages. Every read fails soft
// (a line that cannot be read is left out), and nothing here changes the session: the busy flag is read raw (s.inTurn),
// never through turnBusy, which would clear a stale one.
import { join } from 'node:path'
import { labelOf, type Session } from '../brain/sessions.ts'
import { redact } from '../brain/common.ts'
import { latestTranscriptMtime, transcriptPath } from '../adapters/transcripts.ts'
import { activityLine, clip, fmtDur, listSubagents, parseTranscriptTail, readTranscriptTail, TAIL_BYTES } from '../addons/workers/report.ts'
import type { Router } from './core.ts'

// A session quiet for longer than this shows how long it has been quiet while it is busy.
const QUIET_MS = 5 * 60_000
const HELPERS_LISTED = 3
const NOW_MAX = 200
const MESSAGES_LISTED = 4
const MESSAGE_MAX = 300
const HELPER_MAX = 120

// Everything the status says about a session, as the owner reads it. `now` is the router clock.
export function buildStatusText(router: Router, s: Session, now: number): string {
  const path = safe(() => transcriptPath(router.home, s.cwd, s.backendSessionId))
  // A backend with a turn feed (opencode) says busy itself; any other session is busy while its turn flag is set.
  const backend = router.agentFor(s.key)
  const feed = s.agent !== 'claude' && backend.activity ? backend.activity(s.key) : undefined
  const busy = feed !== undefined ? feed?.busy === true : s.inTurn
  const last = Math.max(s.lastActive, s.lastSentAt, safe(() => (path === null ? null : latestTranscriptMtime(router.home, s.cwd, s.backendSessionId))) ?? 0)
  const helpers = path === null ? [] : safe(() => listSubagents(join(path.replace(/\.jsonl$/, ''), 'subagents'), now, router.secrets)) ?? []

  const lines = [`📊 ${labelOf(s)}`, stateLine(router, s, now, busy, last, helpers.length)]
  if (busy) {
    const doing = safe(() => (path === null ? '' : activityLine(true, parseTranscriptTail(readTranscriptTail(path, TAIL_BYTES), router.secrets))))
    if (doing) lines.push(`Now: ${clip(doing, NOW_MAX)}`)
  }
  if (helpers.length > 0) {
    lines.push(`Helpers: ${helpers.length} running`)
    for (const h of helpers.slice(0, HELPERS_LISTED)) lines.push(`• ${clip(h.description || h.id, HELPER_MAX)}`)
  }
  const recent = s.history.slice(-MESSAGES_LISTED)
  if (recent.length > 0) {
    lines.push('', 'Latest messages')
    for (const m of recent) lines.push(`${m.dir === 'user' ? 'You' : 'Bot'}: ${clip(m.text, MESSAGE_MAX)}`)
  }
  return redact(lines.join('\n'), router.secrets)
}

// The first state that holds: closing, waiting for the owner, busy, helpers only, idle.
function stateLine(router: Router, s: Session, now: number, busy: boolean, last: number, helpers: number): string {
  if (router.closing.has(s.key)) return '🚪 Closing'
  if ([...router.pending.values(), ...router.asks.values()].some((x) => x.session.key === s.key)) return '✋ Waiting for your answer'
  if (busy) {
    const quiet = now - last > QUIET_MS ? ` (quiet for ${fmtDur(now - last)})` : ''
    return `🛠 Working for ${fmtDur(now - s.turnStart)}${quiet}`
  }
  if (helpers > 0) return '🛠 Helpers are working'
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
