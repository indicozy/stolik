// The world of the crash harness, in the parent process: the fake chat and the fake agent. They live here, not in the
// child, so what they recorded survives the child's SIGKILL. The child talks to them over the fork's IPC channel.
export type FakeUpdate = { id: number; key: string; text: string }

// How the fake chat answers a send or a confirm: 'accept' records and answers; 'refuse' records nothing and says no;
// 'timeout' records nothing and never answers; 'silent' records the send, then never answers.
export type ChatMode = 'accept' | 'refuse' | 'timeout' | 'silent'

// How the fake agent answers a hand-over: 'connected' records and answers; 'starting' and 'gone' refuse, recording nothing.
export type AgentState = 'connected' | 'gone' | 'starting'

export type SentRecord = { n: number; text: string }
export type AgentRecord = { n: number; text: string; meta: Record<string, string> }

// What the child asks the world (IPC request body), and the answer it gets back.
export type ChildReq =
  | { t: 'confirm'; upTo: number }
  | { t: 'send'; text: string }
  | { t: 'agent'; text: string; meta: Record<string, string> }
export type ChildReply = { ok: true } | { ok: false; why: string }

export class World {
  readonly updates: FakeUpdate[] = []
  // The keys handed to the child, in order: a key appears again when the child was given it after a restart.
  readonly given: string[] = []
  readonly sent: SentRecord[] = []
  readonly agentGot: AgentRecord[] = []
  confirmedUpTo = 0
  chatMode: ChatMode = 'accept'
  agentState: AgentState = 'connected'

  add(key: string, text: string): FakeUpdate {
    const u: FakeUpdate = { id: this.updates.length + 1, key, text }
    this.updates.push(u)
    return u
  }

  // The updates not yet confirmed, as the chat gives them at start (and after each confirm).
  pending(): FakeUpdate[] {
    const out = this.updates.filter(u => u.id > this.confirmedUpTo)
    for (const u of out) this.given.push(u.key)
    return out
  }

  confirm(upTo: number): void {
    this.confirmedUpTo = Math.max(this.confirmedUpTo, upTo)
  }

  // The answer to one child request, or null when the fake stays silent (the child waits, and the run times out).
  handle(req: ChildReq): ChildReply | null {
    if (req.t === 'confirm' || req.t === 'send') {
      if (this.chatMode === 'timeout' || this.chatMode === 'silent') {
        if (req.t === 'send' && this.chatMode === 'silent') this.sent.push({ n: this.sent.length + 1, text: req.text })
        return null
      }
      if (this.chatMode === 'refuse') return { ok: false, why: 'refused' }
      if (req.t === 'confirm') {
        this.confirm(req.upTo)
      } else {
        this.sent.push({ n: this.sent.length + 1, text: req.text })
      }
      return { ok: true }
    }
    if (this.agentState !== 'connected') return { ok: false, why: this.agentState }
    this.agentGot.push({ n: this.agentGot.length + 1, text: req.text, meta: req.meta })
    return { ok: true }
  }
}
