// Config `buttons: "durable"`: the rows of the permission prompts, as plain data (perm-rows.ts has the rules). Kept apart so
// that the marker bookkeeping (approvals.ts) can read them without a cycle.
import type { SendTarget } from '../brain/chat-types.ts'
import type { ButtonRow, SessionRef } from '../brain/messages-types.ts'
import type { PermissionDetails } from '../brain/approvals.ts'
import type { Router } from './core.ts'
import { errMsg } from './log.ts'

// One permission prompt as it is kept. The strings are written redacted by the store; the three flags of the view are
// fixed from the request as it came in and are never worked out again from the stored strings.
export type StoredPerm = {
  requestId: string
  session: SessionRef
  // The process that asked: only this one ever gets the verdict.
  pid: number | null
  start: string
  text: string
  details: PermissionDetails
  redacted: boolean
  shown: boolean
  expanded: boolean
  // The time of the first request: the expiry counts from it, also over a restart.
  createdAt: number
  to?: SendTarget
}

export type PermRow = { b: ButtonRow; v: StoredPerm }

const isStr = (x: unknown): x is string => typeof x === 'string'

export function readPerm(raw: unknown): StoredPerm | null {
  if (typeof raw !== 'object' || raw === null) return null
  const v = raw as Partial<StoredPerm>
  const d = v.details as Partial<PermissionDetails> | undefined
  const s = v.session as Partial<SessionRef> | undefined
  if (!isStr(v.requestId) || !isStr(v.start) || !isStr(v.text) || typeof v.createdAt !== 'number') return null
  if (v.pid !== null && typeof v.pid !== 'number') return null
  if (typeof v.redacted !== 'boolean' || typeof v.shown !== 'boolean' || typeof v.expanded !== 'boolean') return null
  if (typeof d !== 'object' || d === null || !isStr(d.tool_name) || !isStr(d.description) || !isStr(d.input_preview)) return null
  if (typeof s !== 'object' || s === null || !isStr(s.agent) || !isStr(s.name) || !isStr(s.cwd) || !isStr(s.key)) return null
  return raw as StoredPerm
}

// The prompts that are not over: live ones, and claimed ones (a tap took it and the end of the router cut it off). A row
// that cannot be read is not one of them.
export function openPermRows(router: Router): PermRow[] {
  const messages = router.buttonRows
  if (!messages) return []
  try {
    const rows = [...messages.liveButtons('perm'), ...messages.claimedButtons().filter((b) => b.kind === 'perm')]
    return rows.flatMap((b) => {
      const v = readPerm(b.payload)
      return v ? [{ b, v }] : []
    })
  } catch (e) {
    router.logger.log(`permission rows not read: ${errMsg(e)}`)
    return []
  }
}

// Whether a kept prompt of this Claude pid still waits for the owner.
export function permRowWaits(router: Router, pid: number): boolean {
  const now = router.clock.now()
  return openPermRows(router).some((r) => r.b.state === 'live' && r.v.pid === pid && r.b.expiresAt > now)
}
