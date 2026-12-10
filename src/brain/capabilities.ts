// What each engine can do in a chat session (plan-profiles Stage 3). Pure: no I/O.
// A start line names the features the chosen engine lacks, so the user knows before a message goes nowhere.

import type { Engine } from './profiles.ts'

export type Capability = 'approvals' | 'photos' | 'compact' | 'resume'

const ALL: readonly Capability[] = ['approvals', 'photos', 'compact', 'resume']

const SUPPORTED: Readonly<Record<Engine, readonly Capability[]>> = {
  claude: ALL,
  opencode: [],
  pi: ['resume'],
}

const LABEL: Readonly<Record<Capability, string>> = {
  approvals: 'approvals',
  photos: 'photos',
  compact: '/compact',
  resume: 'resume',
}

// "Not available with opencode: approvals, photos, /compact, resume." or null when the engine has every feature.
export function unavailableLine(engine: Engine): string | null {
  const have = new Set(SUPPORTED[engine])
  const missing = ALL.filter((c) => !have.has(c)).map((c) => LABEL[c])
  return missing.length === 0 ? null : `Not available with ${engine}: ${missing.join(', ')}.`
}
