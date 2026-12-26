// /resume, pure side: which Claude Code sessions the owner can continue from Telegram, their titles, labels and
// button data. The readers that feed it (transcript scan, live session pids) are in adapters/transcripts.ts.
import { basename } from 'node:path'
import type { Session } from '../router/state.ts'
import { chatId } from './sessions.ts'

export const RESUME_LIST_MAX = 10
export const RESUME_TITLE_MAX = 60
export const RESUME_PENDING_TTL_MS = 30 * 60_000
export const RESUME_PENDING_CAP = 20
const LABEL_MAX = 64
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ResumeState = 'ended' | 'live-channel' | 'live-no-channel' | 'live-pi'

// What the scanner reads from one transcript. `path` is the file it came from.
export type TranscriptMeta = {
  id: string
  path: string
  cwd: string
  title: string
  mtime: number
  entrypoint: string | null
  // pi sessions only: the profile name the session runs under.
  profile?: string
  // pi sessions only: the session was started read-only (a missing sidecar field counts as read-only).
  readOnly?: boolean
}

export type ResumeItem = {
  id: string
  path: string
  cwd: string
  title: string
  lastActive: number
  state: ResumeState
  // Which engine the session runs on: 'claude' (a transcript) or 'pi' (a pi state file).
  engine: 'claude' | 'pi'
  profile?: string
  // pi only: a resume keeps the read-only choice of the run.
  readOnly?: boolean
}

// A pi state id (the session's resume key) is a file name; a UUID is a Claude session id, so it is never a pi one.
export const PI_STATE_ID_RE = /^[A-Za-z0-9._-]+$/

export function isResumeId(id: string): boolean {
  return UUID_RE.test(id)
}

// One line, trimmed, at most `max` characters (the last one an ellipsis). Counts code points, not UTF-16 units.
export function cleanTitle(text: string, max: number = RESUME_TITLE_MAX): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, max - 1).join('') + '…'
}

// The AI title, else the last prompt, else the first prompt; a placeholder when none is usable.
export function pickTitle(parts: { aiTitle?: string | null; lastPrompt?: string | null; firstPrompt?: string | null }): string {
  for (const t of [parts.aiTitle, parts.lastPrompt, parts.firstPrompt]) {
    const c = cleanTitle(t ?? '')
    if (c !== '') return c
  }
  return '(untitled session)'
}

// Newest first, at most RESUME_LIST_MAX. Keeps only interactive (entrypoint cli) Claude transcripts with a usable id and
// cwd, and pi state entries (entrypoint pi) with a pi state id. A Claude session id that is live in a channel session is
// 'live-channel'; live without one is 'live-no-channel'. A pi state id in piLiveIds is 'live-pi'.
export function listResumable(
  entries: readonly TranscriptMeta[],
  liveSessionIds: ReadonlySet<string>,
  channelSessionIds: ReadonlySet<string>,
  now: number,
  piLiveIds: ReadonlySet<string> = new Set(),
): ResumeItem[] {
  const newest = new Map<string, TranscriptMeta>()
  for (const e of entries) {
    const ok =
      e.entrypoint === 'pi'
        ? PI_STATE_ID_RE.test(e.id) && !isResumeId(e.id) && e.cwd !== ''
        : isResumeId(e.id) && e.entrypoint === 'cli' && e.cwd !== ''
    if (!ok) continue
    const key = `${e.entrypoint}:${e.id}`
    const prev = newest.get(key)
    if (!prev || e.mtime > prev.mtime) newest.set(key, e)
  }
  return [...newest.values()]
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, RESUME_LIST_MAX)
    .map((e) => {
      const pi = e.entrypoint === 'pi'
      const state: ResumeState = pi
        ? piLiveIds.has(e.id) ? 'live-pi' : 'ended'
        : channelSessionIds.has(e.id) ? 'live-channel' : liveSessionIds.has(e.id) ? 'live-no-channel' : 'ended'
      return {
        id: e.id,
        path: e.path,
        cwd: e.cwd,
        title: e.title,
        lastActive: Math.min(e.mtime, now),
        state,
        engine: pi ? 'pi' : 'claude',
        ...(pi && e.profile !== undefined ? { profile: e.profile } : {}),
        ...(pi ? { readOnly: e.readOnly !== false } : {}),
      }
    })
}

// The channel session that runs transcript `id`: its hook reported the id, or its live pid is the one that
// ~/.claude/sessions maps to the id (covers the gap before the first hook).
export function channelSessionFor(
  id: string,
  sessions: readonly Session[],
  live: ReadonlyMap<string, number>,
): Session | undefined {
  const pid = live.get(id)
  return sessions.find((s) => s.hasChannel && (s.backendSessionId === id || (pid !== undefined && s.pid === pid)))
}

export function relativeAgo(then: number, now: number): string {
  const min = Math.floor(Math.max(0, now - then) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.floor(h / 24)} d ago`
}

const STATE_MARK: Record<ResumeState, string> = {
  ended: '',
  'live-channel': ' · live',
  'live-no-channel': ' · live, no channel',
  'live-pi': ' · live',
}

// Button text: "title · folder · 3 h ago" plus the live mark. Only the title is shortened, to fit Telegram's
// button width.
export function resumeLabel(item: ResumeItem, now: number): string {
  const folder = basename(item.cwd) || item.cwd
  // The short chat id (chatId) of a Claude session: its id is the backend session id.
  const id = item.engine === 'claude' ? ` · ${chatId(item.id)}` : ''
  const rest = ` · ${folder}${id} · ${relativeAgo(item.lastActive, now)}${STATE_MARK[item.state]}`
  const room = LABEL_MAX - Array.from(rest).length
  return cleanTitle(item.title, Math.max(8, room)) + rest
}

export function resumeCallbackData(pendingId: string, idx: number): string {
  return `rz:${pendingId}:${idx}`
}

export function parseResumeCallback(data: string): { pendingId: string; idx: number } | null {
  const m = /^rz:([0-9a-f]{8}):(\d{1,2})$/.exec(data)
  return m ? { pendingId: m[1], idx: Number(m[2]) } : null
}
