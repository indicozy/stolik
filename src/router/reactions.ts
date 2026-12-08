// The reaction a user sees on a message moves with its life in a session: seen or queued when it arrives, working while
// the session uses a tool for it, done when the turn ends. A held message (a gate holds it, see gate.ts) keeps its 😴
// until it is released (then a normal delivery takes over) or dropped (done). The session keeps the messages whose
// reaction is still moving, in s.reacted, so the chat app is called only when a kind changes.
import type { MessageId, ReactKind } from '../brain/chat-types.ts'
import type { Session } from '../brain/sessions.ts'
import type { Router } from './core.ts'

// Messages a session follows at a time. The oldest is forgotten; its reaction stays as it is.
export const REACTED_MAX = 20

// What happened in the session: a tool ran (PostToolUse), the turn ended (Stop), or the session went idle at its prompt
// (Notification idle_prompt, a stale turn, or a close).
export type ReactEvent = 'tool' | 'stop' | 'idle'

// Sets a message's reaction. The chat app is called only when the kind changes from the one the session last set. 'done'
// ends the message's life: it leaves the list.
export function track(router: Router, s: Session, id: MessageId, kind: ReactKind): void {
  const i = s.reacted.findIndex((e) => e.id === id)
  const prev = i === -1 ? undefined : s.reacted[i].kind
  if (i !== -1) s.reacted.splice(i, 1)
  if (kind !== 'done') {
    s.reacted.push({ id, kind })
    while (s.reacted.length > REACTED_MAX) s.reacted.shift()
  }
  if (prev !== kind) router.chat.react(id, kind).catch(() => {})
}

// Moves every followed message on for an event. A held message is never moved here (only release or drop ends its hold).
export function advance(router: Router, s: Session, event: ReactEvent): void {
  for (const e of [...s.reacted]) {
    if (e.kind === 'held') continue
    let next: ReactKind | null = null
    if (event === 'tool') {
      if (e.kind === 'seen' || e.kind === 'queued') next = 'working'
    } else if (event === 'stop') {
      if (e.kind === 'seen' || e.kind === 'working') next = 'done'
      else if (e.kind === 'queued') next = 'working'
    } else {
      next = 'done'
    }
    if (next !== null) track(router, s, e.id, next)
  }
}
