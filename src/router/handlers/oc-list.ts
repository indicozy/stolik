// Router /oc: the opencode desk's recent sessions as buttons, and the tap that attaches one (T6).
import { atTap, dropShown, endTap, HANDLED_TEXT, keepShown, placeShown, takeTap } from '../buttons.ts'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'
import type { ButtonPress } from '../../brain/chat-types.ts'
import type { MessageId, SendTarget } from '../../brain/chat-types.ts'
import { cleanTitle, relativeAgo } from '../../brain/resume.ts'
import { openTopicOfDir } from '../../brain/topics.ts'
import type { OcSessionInfo } from '../../adapters/agent/opencode-service-client.ts'
import { serviceKey } from '../../adapters/agent/opencode-service.ts'
import { errMsg } from '../log.ts'
import { logOutgoing, say } from '../send.ts'
import { newRouteId, type PendingOc } from '../shared.ts'
import { sendTarget } from '../topics.ts'
import type { Router } from '../core.ts'

export const OC_LIST_FETCH = 40
export const OC_LIST_MAX = 10
export const OC_PENDING_CAP = 20
export const OC_PENDING_TTL_MS = 30 * 60_000
const LABEL_MAX = 64
// The last assistant text sent into the session's topic on attach.
export const OC_LAST_TEXT_MAX = 1500

const TMP_ROOTS = ['/tmp', tmpdir()]

// True for a folder inside a temp root (the root itself counts). Scratch sessions are not offered.
export function underTmp(dir: string): boolean {
  return TMP_ROOTS.some((r) => {
    const base = r.replace(/\/+$/, '')
    return dir === base || dir.startsWith(base + '/')
  })
}

// The sessions the picker offers: top-level ones in a folder outside the temp roots; with a scope (a folder topic) only
// that folder's. The service's order (newest first) is kept, and the list is cut to OC_LIST_MAX.
export function ocPickable(list: OcSessionInfo[], scopeCwd?: string): OcSessionInfo[] {
  return list
    .filter((s) => !s.parentID && s.dir !== '' && !underTmp(s.dir) && (scopeCwd === undefined || s.dir === scopeCwd))
    .slice(0, OC_LIST_MAX)
}

// The button text: title · folder · age. A ✓ marks a session already attached.
export function ocLabel(s: OcSessionInfo, now: number, attached: boolean): string {
  const folder = basename(s.dir) || s.dir
  const age = s.lastAt === null ? '' : ` · ${relativeAgo(s.lastAt, now)}`
  const rest = ` · ${folder}${age}`
  const mark = attached ? '✓ ' : ''
  const room = LABEL_MAX - Array.from(rest + mark).length
  return mark + cleanTitle(s.title, Math.max(8, room)) + rest
}

export function ocCallbackData(pendingId: string, idx: number): string {
  return `oc:${pendingId}:${idx}`
}

export function parseOcCallback(data: string): { pendingId: string; idx: number } | null {
  const m = /^oc:([0-9a-f]{8}):(\d{1,2})$/.exec(data)
  return m ? { pendingId: m[1], idx: Number(m[2]) } : null
}

// /oc: the desk's sessions as buttons, newest first. With a scope (`/oc` typed in a folder topic) only that folder's
// sessions are listed, and the picker and its taps stay in that topic.
export async function sendOcList(router: Router, replyTo: MessageId, scope?: { cwd: string; to: SendTarget }): Promise<void> {
  if (!router.desk) return say(router, 'opencode desk sessions are off.', replyTo, scope?.to)
  const list = await router.desk.list(OC_LIST_FETCH)
  if (list === null) return say(router, 'opencode service is not running', replyTo, scope?.to)
  const items = ocPickable(list, scope?.cwd)
  if (items.length === 0) return say(router, 'No opencode sessions found.', replyTo, scope?.to)
  const now = router.clock.now()
  const id = newRouteId()
  putOc(router, id, items, now, scope?.to)
  const rows = items.map((it, i) => [{ text: ocLabel(it, now, router.registry.get(serviceKey(it.id)) !== undefined), data: ocCallbackData(id, i) }])
  // Config `buttons` "durable": the list and its buttons as shown are kept as a row (buttons.ts).
  const kept = router.ocLists.get(id)
  if (kept) keepShown(router, 'oc', id, kept, rows.flat().map((b) => ({ label: b.text, data: b.data })), OC_PENDING_TTL_MS, OC_PENDING_CAP, kept.to ? { to: kept.to } : {})
  const to = scope ? scope.to : sendTarget(router, 'resume-picker')
  const text = 'Pick an opencode session to attach. Its messages come here from then on.'
  await router.chat
    .sendText(text, { rows, replyTo, ...to })
    .then((msgId) => {
      placeShown(router, 'oc', id, msgId, to.dm === true)
      logOutgoing(router, { kind: 'oc', text, topic_id: to.thread ?? null, tg_message_id: msgId })
    })
    .catch((e) => router.logger.log(`send failed: ${errMsg(e)}`))
}

export function putOc(router: Router, id: string, items: OcSessionInfo[], now: number, to?: SendTarget): void {
  if (router.ocLists.size >= OC_PENDING_CAP) {
    const oldest = router.ocLists.keys().next().value
    if (oldest !== undefined) router.ocLists.delete(oldest)
  }
  const p: PendingOc = { items, createdAt: now, ...(to ? { to } : {}) }
  router.ocLists.set(id, p)
}

// A tap attaches the session. The tap is the owner's consent, so a session the user detached before attaches again,
// and a session in an untrusted folder attaches too.
export async function onOcCallback(router: Router, cb: ButtonPress, r: { pendingId: string; idx: number }): Promise<void> {
  const answer = (t?: string) => router.chat.ackButton(cb.pressId, t).catch(() => {})
  const desk = router.desk
  if (!desk) return answer('opencode desk sessions are off')
  // Config `buttons` "durable": the list is read from its row, once, and the tap acts on what the keyboard showed.
  const at = atTap<PendingOc>(router, 'oc', r.pendingId)
  if (at.state === 'used') return answer(HANDLED_TEXT)
  if (at.state === 'live') router.ocLists.set(r.pendingId, at.v)
  else if (at.state === 'gone') router.ocLists.delete(r.pendingId)
  const p = router.ocLists.get(r.pendingId)
  const item = p?.items[r.idx]
  if (!p || !item || router.clock.now() - p.createdAt > OC_PENDING_TTL_MS) {
    router.ocLists.delete(r.pendingId)
    dropShown(router, 'oc', r.pendingId)
    return answer('expired, send /oc again')
  }
  // The tap is a claim there, so the attach runs once.
  if (!takeTap(router, 'oc', r.pendingId, cb)) return answer(HANDLED_TEXT)
  try {
    return await ocTapped(router, desk, p, item, answer)
  } finally {
    endTap(router, 'oc', r.pendingId, 'done')
  }
}

async function ocTapped(router: Router, desk: NonNullable<Router['desk']>, p: PendingOc, item: OcSessionInfo, answer: (t?: string) => Promise<void>): Promise<void> {
  const to = p.to ?? {}
  await answer()
  if (router.registry.get(serviceKey(item.id))) {
    return say(router, `${item.title} is already attached.`, undefined, to)
  }
  await desk.attach({ id: item.id, dir: item.dir, title: item.title })
  const s = router.registry.get(serviceKey(item.id))
  const topic = openTopicOfDir(router.topics, item.dir)
  const where = topic ? ` Write in "${topic.name}".` : ''
  await say(router, `Attached ${item.title}.${where} At the desk: opencode -s ${item.id}`, undefined, to)
  const text = await desk.lastText(item.id)
  if (text) {
    const cut = Array.from(text).slice(0, OC_LAST_TEXT_MAX).join('')
    await say(router, cut, undefined, s ? sendTarget(router, 'answer', s) : to)
  }
}
