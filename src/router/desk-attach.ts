// Auto-attach of opencode desk sessions (T5b). A top-level session that starts a turn in a folder Claude trusts, or in a
// folder listed in opencodeFolders, gets a registry entry and its folder topic. The decisions are pure; the lookup and the
// attach are injected, so the tests need no network.
import { expandHome } from '../config.ts'
import type { OcSessionInfo } from '../adapters/agent/opencode-service-client.ts'
import type { SessionKey } from '../brain/sessions.ts'
import type { Router } from './core.ts'
import { attachDesk, type DeskInfo } from './handlers/agent-events.ts'

// Sessions refused by the rule are remembered so each is looked up once. The oldest is dropped past this count.
export const REJECTED_CAP = 500

export type DeskAttachDeps = {
  home: string
  // opencodeFolders as configured (absolute or ~/).
  folders: readonly string[]
  // The realpath of a path, or null when it does not exist.
  realpath: (path: string) => string | null
  // Claude's trust gate (router.agent.isTrusted), called with a realpath.
  isTrusted: (realFolder: string) => boolean
  // The session from the service; null when the lookup fails (then it is not remembered, and a later event retries).
  fetchSession: (id: string) => Promise<OcSessionInfo | null>
  attach: (info: DeskInfo) => Promise<void>
}

// The realpath of the session's folder when the session may attach on its own (top-level, and the folder is trusted or
// listed), else null.
export function allowedFolder(s: Pick<OcSessionInfo, 'dir' | 'parentID'>, deps: Pick<DeskAttachDeps, 'home' | 'folders' | 'realpath' | 'isTrusted'>): string | null {
  if (s.parentID || !s.dir) return null
  const real = deps.realpath(s.dir)
  if (real === null) return null
  if (deps.isTrusted(real)) return real
  for (const f of deps.folders) {
    if (deps.realpath(expandHome(f, deps.home)) === real) return real
  }
  return null
}

// The auto-attach handler: called for a session id the desk did not attach (the backend's onUnattached). `refuse` puts an
// id in the rejected set (a session the user detached); `allow` takes it out (a session the user attached again).
export type AutoAttach = ((id: string) => Promise<void>) & { refuse(id: string): void; allow(id: string): void }

// A session already looked at and refused is skipped without a request; a session in flight is not looked up twice.
export function makeAutoAttach(deps: DeskAttachDeps): AutoAttach {
  const rejected = new Set<string>()
  const busy = new Set<string>()
  const refuse = (id: string) => {
    rejected.add(id)
    if (rejected.size > REJECTED_CAP) rejected.delete(rejected.values().next().value as string)
  }
  const run = async (id: string): Promise<void> => {
    if (rejected.has(id) || busy.has(id)) return
    busy.add(id)
    try {
      const s = await deps.fetchSession(id)
      if (s === null) return
      const real = allowedFolder(s, deps)
      if (real === null) return refuse(id)
      await deps.attach({ id: s.id, dir: real, title: s.title })
    } finally {
      busy.delete(id)
    }
  }
  return Object.assign(run, { refuse, allow: (id: string) => void rejected.delete(id) })
}

// At start, the sessions attached before the restart get their registry entry and topic back.
export async function restoreDesk(router: Router, desk: { attached(): Array<DeskInfo & { key: SessionKey }>; attach(info: DeskInfo): SessionKey }): Promise<void> {
  for (const a of desk.attached()) {
    await attachDesk(router, desk, { id: a.id, dir: a.dir, title: a.title })
  }
}
