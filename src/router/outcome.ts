// Inbound outcomes (design §Observability): every inbound chat message ends in one final `inbound_outcome` event, in the
// structured log and the audit log. `queued` is written once while a message waits for a session that is starting; the
// later delivery or failure is the final one. A message's slot is opened when it arrives; work that runs later (a
// queued message delivered by a register) settles it under the message's own flow (flowOf).
import type { Inbound } from '../brain/chat-types.ts'
import type { GateDrop } from '../ports.ts'
import type { SessionRef } from '../brain/messages-types.ts'
import type { Session } from '../brain/sessions.ts'
import { currentTrace, newTraceId, runTraced } from '../brain/observe.ts'
import type { Router } from './core.ts'
import { crashPoint } from './crashpoint.ts'
import { emit } from './log.ts'

export type Outcome = 'delivered' | 'queued' | 'command' | 'addon' | 'refused' | 'dropped' | 'failed'

// `target`, `content`, `repeat` and `detail` are for the message store only; they are not logged.
export type OutcomeFields = { session?: string; reason?: string; target?: SessionRef; content?: string; repeat?: boolean; detail?: string }

export function sessionRef(s: Session): SessionRef {
  return { agent: s.agent, name: s.name, cwd: s.cwd, backendSessionId: s.backendSessionId, spawnToken: s.backendKey ?? null, key: String(s.key), ...(s.startedWith ? { start: s.startedWith } : {}) }
}

type Slot = { trace: string; any: boolean; final: boolean; queued: boolean; queuedReason: string | undefined; problem: string | null }
const slots = new WeakMap<Inbound, Slot>()

// Opens the slot of an inbound message (once, when it arrives). Its trace is the flow running now, or a new one.
export function openInbound(m: Inbound): void {
  if (slots.has(m)) return
  slots.set(m, { trace: currentTrace() ?? newTraceId(), any: false, final: false, queued: false, queuedReason: undefined, problem: null })
}

// The trace and message id of an inbound message's flow, for work that runs outside it (undefined without a slot).
export function flowOf(m: Inbound): { trace: string; messageId: string } | undefined {
  const s = slots.get(m)
  return s ? { trace: s.trace, messageId: m.messageId } : undefined
}

// A problem met while handling the message (a failed download or transcription). A message that is not delivered after
// it ends as failed rather than dropped. Only the first problem is kept.
export function noteProblem(m: Inbound, reason: string): void {
  const s = slots.get(m)
  if (s && s.problem === null) s.problem = reason
}

export function problemOf(m: Inbound): string | null {
  return slots.get(m)?.problem ?? null
}

// Settles a message's outcome. The first final outcome wins; `queued` is written once and is not final.
export function settle(router: Router, m: Inbound, outcome: Outcome, fields: OutcomeFields = {}): void {
  const s = slots.get(m)
  if (!s || s.final) return
  // A second `queued` for the same wait is nothing new. A different wait (the owner's choice that starts a session) is
  // passed on to the row, but its log line and audit event stay written once, for the first.
  let again = false
  if (outcome === 'queued') {
    if (s.queued && s.queuedReason === fields.reason) return
    again = s.queued
    s.queued = true
    s.queuedReason = fields.reason
  } else {
    s.final = true
  }
  s.any = true
  router.intake?.noteOutcome(m.intakeKeys ?? [], outcome, fields)
  if (again) return
  const extra: Record<string, string> = {}
  if (fields.session !== undefined) extra.session = fields.session
  if (fields.reason !== undefined) extra.reason = fields.reason
  runTraced(
    s.trace,
    () => {
      emit(outcome === 'failed' ? 'warn' : 'info', 'inbound', 'inbound_outcome', { message_id: m.messageId, outcome, ...extra })
      router.audit.event({ event: 'inbound_outcome', message_id: m.messageId, outcome, ...extra })
    },
    m.messageId,
  )
}

// The message is kept in the message store and waits there (mode "keep"): its flow is over. What the code that was handling
// it settles after this (a "not delivered" of its caller) must not end the row that waits.
export function closeKept(m: Inbound): void {
  const s = slots.get(m)
  if (!s) return
  s.any = true
  s.final = true
}

// A message that prepare or a routing step did not deliver: failed when a problem was noted (a download or transcription
// that failed), else dropped with the reason given.
export function settleNotDelivered(router: Router, m: Inbound, reason = 'not_delivered'): void {
  const problem = problemOf(m)
  if (problem !== null) settle(router, m, 'failed', { reason: problem })
  else settle(router, m, 'dropped', { reason })
}

// Runs `work` and then settles the message as `outcome` if nothing has settled it (the branch's default).
export async function settleAfter(router: Router, m: Inbound, outcome: Outcome, fields: OutcomeFields, work: Promise<unknown>): Promise<void> {
  await work
  settleDefault(router, m, outcome, fields)
}

// The same for work that must not run twice by itself: its step is kept in the message store before it starts, so a start
// after a crash can tell that it may have run (atRestart in brain/inbox.ts).
export async function settleStep(router: Router, m: Inbound, step: string, outcome: Outcome, fields: OutcomeFields, work: () => Promise<unknown>): Promise<void> {
  router.intake?.noteStep(m.intakeKeys ?? [], step)
  crashPoint('command:after-step')
  await work()
  crashPoint('command:after-effect')
  settleDefault(router, m, outcome, fields)
}

// Settles a message only when nothing has settled it yet: the default for a branch that does not know more.
export function settleDefault(router: Router, m: Inbound, outcome: Outcome, fields: OutcomeFields = {}): void {
  if (slots.get(m)?.any) return
  settle(router, m, outcome, fields)
}

// True when nothing has settled the message yet (the flow ended without an outcome).
export function unsettled(m: Inbound): boolean {
  const s = slots.get(m)
  return s !== undefined && !s.any
}

// One line for a start of a session: its success or its failure, with the time it took (`startedAt` is the clock reading
// when the start was queued).
export function logStart(router: Router, project: string, startedAt: number, failure: string | null, session?: string): void {
  const ms = router.clock.now() - startedAt
  if (failure === null) {
    emit('info', 'start', 'session started', { project, session: session ?? project, ms })
  } else {
    emit('warn', 'start', `session did not start: ${failure}`, { project, ms, reason: failure })
  }
}

// A message the socket gate dropped: its type, the hook event name when it is a hook, and the names (not the arguments)
// of the caller's process chain.
export function logSocketDrop(d: GateDrop): void {
  emit('info', 'socket', `dropped ${d.type}: ${d.reason}`, {
    type: d.type,
    ...(d.hook !== undefined ? { hook: d.hook } : {}),
    chain: d.chain.join(' > '),
  })
}
