// The world of the crash harness, in the parent process: the updates a scenario sends, and the journal the child writes.
// The child writes each send, hand-over, confirm, start and kill to the journal before it returns, so what it did is on
// disk when it is killed. The parent folds the journal after each child exit and feeds the next child from it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// One chat update the scenario sends: the owner's text, numbered from 1 (the message id is the number). A voice note has
// no text of its own: its file is downloaded and the fake transcription gives it the words 'spoken words'.
// A tap has no text: `tap` is a pattern, and the newest button whose label or callback data matches it is tapped.
export type FakeUpdate = { id: number; text: string; voice?: true; tap?: string }

export type JournalRec =
  | { t: 'given'; id: number; at: number }
  | { t: 'confirm'; upTo: number; at: number }
  | { t: 'send'; text: string; at: number }
  | { t: 'handover'; content: string; mid: string; at: number }
  | { t: 'started'; token: string; at: number }
  | { t: 'transcribe'; at: number }
  | { t: 'killed'; name: string; at: number }
  | { t: 'verdict'; requestId: string; behavior: string; at: number }

// What the parent knows of the run: the journal, folded.
export type Folded = {
  given: number[]
  confirmedUpTo: number
  sent: string[]
  handovers: string[]
  handMsgs: string[] // the chat message id each hand-over carried, in the order of handovers
  started: string[] // the spawn token of each start of a session, in order
  transcribes: number
  killed: string[]
  verdicts: string[] // each permission verdict a session got, as "<behavior> <request id>", in order
  lastAt: number | null
}

// The parent's order for one start: what the child does at its start. `startup`: the session of the scenario's folder
// registers at once. `registerNow`: a session the child starts registers after the start. `registerToken`: a session
// started by an earlier run registers now, with that spawn token.
export type ParentMsg = {
  t: 'updates'
  items: FakeUpdate[]
  startAt: number | null
  startup: boolean
  refuseSends: boolean
  registerNow: boolean
  registerToken: string | null
  burst: boolean
  // The mode of the message store in this start: 'on' when it is left out.
  inbox?: 'on' | 'keep'
  // The outbox scenarios. `outbox`: the router's outbox mode (absent: 'memory'); with it the child also lets the outbox go
  // on at its start, as the connected chat does. `answer`: the folder's session answers with this text once the updates
  // are handed in.
  outbox?: 'memory' | 'shadow' | 'durable'
  answer?: string
  // The button scenarios. `buttons`: the router's buttons mode. `second`: a session of a second folder registers at the
  // start too, so a plain text asks which session. `permission`: the folder's session asks for this permission (a request
  // id) at the start, with the owner away. `taps`: taps made in this start once the updates are in (patterns, as a tap of
  // an update).
  buttons?: 'durable'
  second?: boolean
  permission?: string
  taps?: string[]
}
export type ChildMsg = { t: 'hello' } | { t: 'settled' }

export const JOURNAL_FILE = 'journal.jsonl'

export function readJournal(stateDir: string): Folded {
  const out: Folded = {
    given: [], confirmedUpTo: 0, sent: [], handovers: [], handMsgs: [], started: [], transcribes: 0, killed: [], verdicts: [], lastAt: null,
  }
  const file = join(stateDir, JOURNAL_FILE)
  if (!existsSync(file)) return out
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '') continue
    const r = JSON.parse(line) as JournalRec
    out.lastAt = out.lastAt === null ? r.at : Math.max(out.lastAt, r.at)
    if (r.t === 'given') out.given.push(r.id)
    else if (r.t === 'confirm') out.confirmedUpTo = Math.max(out.confirmedUpTo, r.upTo)
    else if (r.t === 'send') out.sent.push(r.text)
    else if (r.t === 'handover') {
      out.handovers.push(r.content)
      out.handMsgs.push(r.mid)
    } else if (r.t === 'started') out.started.push(r.token)
    else if (r.t === 'transcribe') out.transcribes += 1
    else if (r.t === 'verdict') out.verdicts.push(`${r.behavior} ${r.requestId}`)
    else out.killed.push(r.name)
  }
  return out
}

// The updates the chat gives at a start: those not yet confirmed.
export function pendingUpdates(updates: FakeUpdate[], confirmedUpTo: number): FakeUpdate[] {
  return updates.filter(u => u.id > confirmedUpTo)
}
