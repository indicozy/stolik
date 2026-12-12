// Auto-attach of opencode desk sessions (T5b). A top-level session that starts a turn in a folder Claude trusts, or in a
// folder listed in opencodeFolders, gets a registry entry and its folder topic. The decisions are pure; the lookup and the
// attach are injected, so the tests need no network.
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { expandHome } from '../config.ts'
import type { OcSessionInfo } from '../adapters/agent/opencode-service-client.ts'
import type { SessionKey } from '../brain/sessions.ts'
import type { Router } from './core.ts'
import { attachDesk, type DeskInfo } from './handlers/agent-events.ts'
import { errMsg, warn } from './log.ts'

// Sessions refused by the rule are remembered so each is looked up once. The oldest is dropped past this count.
export const REJECTED_CAP = 500

// The owner's detaches (/close), kept in a file so they survive a restart: a JSON array of session ids. A missing or bad
// file reads as empty.
export function loadRefused(file: string): string[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
  } catch {
    return []
  }
}

// Writes the owner's detaches: a temp file made 0600, then renamed over the target.
export function saveRefused(file: string, ids: Iterable<string>): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, JSON.stringify([...ids], null, 2), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // The temp file was never made.
    }
    throw e
  }
}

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
  // The file the owner's detaches are kept in. Absent: kept in memory only.
  refusedFile?: string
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

// The auto-attach handler: called for a session id the desk did not attach (the backend's onUnattached). `refuse` keeps an
// id the owner detached (saved, so it survives a restart); `allow` takes it out (a session the user attached again).
export type AutoAttach = ((id: string) => Promise<void>) & { refuse(id: string): void; allow(id: string): void }

// A session already looked at and refused is skipped without a request; a session in flight is not looked up twice.
export function makeAutoAttach(deps: DeskAttachDeps): AutoAttach {
  // Folder rejections: in memory only, capped.
  const rejected = new Set<string>()
  // The owner's detaches: kept, and written to refusedFile on each change.
  const owner = new Set<string>(deps.refusedFile ? loadRefused(deps.refusedFile) : [])
  const busy = new Set<string>()
  const persist = () => {
    if (!deps.refusedFile) return
    try {
      saveRefused(deps.refusedFile, owner)
    } catch (e) {
      warn(`opencode refused list: ${errMsg(e)}`, 'opencode-desk')
    }
  }
  const reject = (id: string) => {
    rejected.add(id)
    if (rejected.size > REJECTED_CAP) rejected.delete(rejected.values().next().value as string)
  }
  const run = async (id: string): Promise<void> => {
    if (owner.has(id) || rejected.has(id) || busy.has(id)) return
    busy.add(id)
    try {
      const s = await deps.fetchSession(id)
      if (s === null) return
      const real = allowedFolder(s, deps)
      if (real === null) return reject(id)
      await deps.attach({ id: s.id, dir: real, title: s.title })
    } finally {
      busy.delete(id)
    }
  }
  const refuse = (id: string) => {
    rejected.delete(id)
    owner.add(id)
    persist()
  }
  const allow = (id: string) => {
    rejected.delete(id)
    if (owner.delete(id)) persist()
  }
  return Object.assign(run, { refuse, allow })
}

// At start, the sessions attached before the restart get their registry entry and topic back.
export async function restoreDesk(router: Router, desk: { attached(): Array<DeskInfo & { key: SessionKey }>; attach(info: DeskInfo): SessionKey }): Promise<void> {
  for (const a of desk.attached()) {
    await attachDesk(router, desk, { id: a.id, dir: a.dir, title: a.title })
  }
}
