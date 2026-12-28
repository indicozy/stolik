// The keep-warm window of a session, read from the cache-tax mod's store. The mod pings a session's prompt cache while its
// window is open, and it writes `"deadline:<session id>": <epoch ms>` into ~/.claude/plugins/store/cache-tax_*.json. A
// deadline in the future means the mod still keeps the session warm. This module only reads; it never writes the store.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_ID_RE } from './transcripts.ts'

const STORE_DIR = ['.claude', 'plugins', 'store']
const STORE_FILE_PREFIX = 'cache-tax_'

// The deadline (epoch ms) the mod holds for a session, or null when there is none: no session id that fits the hooks'
// shape, no store file, a bad JSON file, or a value that is not a positive finite number. Never throws. When several
// store files hold a deadline for the session, the latest one counts.
export function keepwarmUntil(home: string, sessionId: string | null): number | null {
  if (sessionId === null || !SESSION_ID_RE.test(sessionId)) return null
  const key = `deadline:${sessionId}`
  const dir = join(home, ...STORE_DIR)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  let latest: number | null = null
  for (const name of names) {
    if (!name.startsWith(STORE_FILE_PREFIX) || !name.endsWith('.json')) continue
    const value = deadlineIn(join(dir, name), key)
    if (value !== null && (latest === null || value > latest)) latest = value
  }
  return latest
}

// The deadline under `key` in one store file, or null when the file is unreadable or the value is not usable.
function deadlineIn(path: string, key: string): number | null {
  let data: unknown
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const v = (data as Record<string, unknown>)[key]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
}
