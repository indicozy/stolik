// Router handler for backend events (AgentEvent, src/ports.ts): a session's turn ends, prompts, failures and closes
// reach the router the way the hooks report them. Also attaches an opencode desk session.
import type { AgentEvent } from '../../ports.ts'
import type { SessionKey } from '../../brain/sessions.ts'
import { errMsg } from '../log.ts'
import type { Router } from '../core.ts'
import { dropTopicNext } from '../shared.ts'
import { sendForSession } from '../send.ts'
import { announceTerminated, onSessionRegistered } from '../topics.ts'
import { markPrompt, markStop } from '../state.ts'
import { onTurnEnded } from './socket.ts'

export async function onAgentEvent(router: Router, e: AgentEvent): Promise<void> {
  const s = router.registry.get(e.key)
  if (!s) return
  const now = router.clock.now()
  switch (e.type) {
    case 'user-prompted':
      markPrompt(s, now)
      return
    case 'turn-ended':
      await onTurnEnded(router, s, {
        stopHookActive: false,
        lastMessage: e.lastMessage,
        force: e.fromChat === true,
        keepPending: e.keepPending === true,
      })
      return
    case 'notification': {
      if (e.notificationType !== 'opencode_failed') return
      let forwarded = false
      try {
        await sendForSession(router, s, '⚠️ opencode: ' + (e.message ?? ''), 'response', [], 'hook')
        forwarded = true
      } catch (err) {
        router.logger.log(`opencode notice failed: ${errMsg(err)}`)
      }
      markStop(s, forwarded, now)
      return
    }
    case 'session-closed':
      announceTerminated(router, s)
      dropTopicNext(router, (n) => n.q.token === s.backendKey)
      router.registry.remove(e.key)
      return
    default:
      return
  }
}

// An opencode desk session (from the service's session list): registered under its `oc:` key, attached on the backend,
// then given its folder topic.
export interface DeskInfo {
  id: string
  dir: string
  title: string
}

export async function attachDesk(router: Router, backend: { attach(info: DeskInfo): SessionKey }, info: DeskInfo): Promise<void> {
  const s = router.registry.registerExternal('oc:' + info.id, info.dir, router.clock.now(), 'opencode-desk')
  backend.attach(info)
  await onSessionRegistered(router, s)
}
