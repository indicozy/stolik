// `/backends` and the backend state in `/profiles` (stage 4c): the local model servers, up or down, their sessions, and
// `/backends stop <name>` for one that stolik started and that has no sessions.
import type { Inbound } from '../../brain/chat-types.ts'
import type { BackendState } from '../../brain/profiles.ts'
import type { Router } from '../core.ts'
import { say } from '../send.ts'

export const NO_BACKENDS_TEXT = 'No backends are configured.'
const USAGE_TEXT = 'Usage: /backends, or /backends stop <name>.'

type Row = BackendState & { graceEndsAt: number | null }

// The state of every configured backend: a fresh health check for each (the checks run together), the pool's counts.
export async function backendStates(router: Router): Promise<Map<string, Row>> {
  const out = new Map<string, Row>()
  const pool = router.backendPool
  if (!pool) return out
  const backends = [...router.profiles.backends.values()]
  const ups = await Promise.all(backends.map(b => pool.health(b.name)))
  backends.forEach((b, i) => {
    const st = pool.status(b.name)
    out.set(b.name, { up: ups[i] ?? false, sessions: st.sessions, maxSessions: b.maxSessions, startedByStolik: st.startedByStolik, graceEndsAt: st.graceEndsAt })
  })
  return out
}

// `name — up, 0/1 sessions[, started by stolik][, stopping in N min]`
function listLine(name: string, st: Row, now: number): string {
  const parts = [st.up ? 'up' : 'down', `${st.sessions}/${st.maxSessions} sessions`]
  if (st.startedByStolik) parts.push('started by stolik')
  if (st.graceEndsAt !== null) parts.push(`stopping in ${Math.max(1, Math.ceil((st.graceEndsAt - now) / 60_000))} min`)
  return `${name} — ${parts.join(', ')}`
}

export async function backendsCommand(router: Router, arg: string, m: Inbound, now: number): Promise<void> {
  const pool = router.backendPool
  if (!pool || router.profiles.backends.size === 0) return say(router, NO_BACKENDS_TEXT, m.messageId)
  const [sub, name, ...rest] = arg.trim().split(/\s+/)
  if (sub === '') {
    const states = await backendStates(router)
    const lines = [...states].map(([n, st]) => listLine(n, st, now))
    return say(router, lines.join('\n'), m.messageId)
  }
  if (sub === 'stop' && name !== undefined && rest.length === 0) {
    const r = await pool.stopNow(name)
    return say(router, r.ok ? `Stopped ${name}.` : r.reason, m.messageId)
  }
  return say(router, USAGE_TEXT, m.messageId)
}
