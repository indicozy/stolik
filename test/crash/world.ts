// The world of the crash harness, in the parent process: the updates a scenario sends, and the journal the child writes.
// The child writes each send, hand-over, confirm and kill to the journal before it returns, so what it did is on disk
// when it is killed. The parent folds the journal after each child exit and feeds the next child from it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// One chat update the scenario sends: the owner's text, numbered from 1 (the message id is the number).
export type FakeUpdate = { id: number; text: string }

export type JournalRec =
  | { t: 'given'; id: number; at: number }
  | { t: 'confirm'; upTo: number; at: number }
  | { t: 'send'; text: string; at: number }
  | { t: 'handover'; content: string; at: number }
  | { t: 'killed'; name: string; at: number }

// What the parent knows of the run: the journal, folded.
export type Folded = {
  given: number[]
  confirmedUpTo: number
  sent: string[]
  handovers: string[]
  killed: string[]
  lastAt: number | null
}

export type ParentMsg = { t: 'updates'; items: FakeUpdate[]; startAt: number | null }
export type ChildMsg = { t: 'hello' } | { t: 'settled' }

export const JOURNAL_FILE = 'journal.jsonl'

export function readJournal(stateDir: string): Folded {
  const out: Folded = { given: [], confirmedUpTo: 0, sent: [], handovers: [], killed: [], lastAt: null }
  const file = join(stateDir, JOURNAL_FILE)
  if (!existsSync(file)) return out
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line === '') continue
    const r = JSON.parse(line) as JournalRec
    out.lastAt = out.lastAt === null ? r.at : Math.max(out.lastAt, r.at)
    if (r.t === 'given') out.given.push(r.id)
    else if (r.t === 'confirm') out.confirmedUpTo = Math.max(out.confirmedUpTo, r.upTo)
    else if (r.t === 'send') out.sent.push(r.text)
    else if (r.t === 'handover') out.handovers.push(r.content)
    else out.killed.push(r.name)
  }
  return out
}

// The updates the chat gives at a start: those not yet confirmed.
export function pendingUpdates(updates: FakeUpdate[], confirmedUpTo: number): FakeUpdate[] {
  return updates.filter(u => u.id > confirmedUpTo)
}
