// Profiles and backends (docs/plan-profiles.md, Stage 1). Pure: no I/O, no router state. A profile names an engine, a
// model, an optional backend and the words that select it. resolveProfiles checks the whole set and throws a clear Error
// for anything that cannot run; config.ts calls it when config.json loads, so a bad file fails at load.
import type { TgConfig } from '../config.ts'
import { PREFIX_WORDS } from './prefixes.ts'
import { ROUTER_COMMANDS } from '../router/command-words.ts'

export type Engine = 'claude' | 'opencode' | 'pi'
export type ConfigInput = Pick<TgConfig, 'claudeModel' | 'opencodeModel' | 'defaultAgent' | 'defaultProfile' | 'profiles' | 'backends'>

export type PiBlock = {
  baseUrl: string
  contextWindow: number
  maxTokens: number
  apiKeyEnv: string | null
  autoResume: boolean
}

export type ResolvedProfile = {
  name: string
  engine: Engine
  // Null: the engine's own default (Claude Code's model, opencode's model).
  model: string | null
  backend: string | null
  aliases: string[]
  quota: 'claude' | 'none'
  env: Record<string, string> | null
  pi: PiBlock | null
  // True: every start of this profile is read-only (plan mode), even one asked for as writable.
  readOnly: boolean
  // True for claude and opencode when the config does not define them.
  implicit: boolean
}

export type ResolvedBackend = {
  name: string
  start: string[] | null
  stop: string[] | null
  health: string | null
  launchPrefix: string[]
  desk: 'refuse' | 'allow'
  maxSessions: number
  graceMinutes: number
  startTimeoutSec: number
}

export type ResolvedProfiles = {
  profiles: Map<string, ResolvedProfile>
  backends: Map<string, ResolvedBackend>
  defaultName: string
}

const lower = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ')

// Every built-in prefix word ("to", "new", "oc", "quick question", ...), lower case. An alias may not be one of them.
const BUILT_IN_PREFIX_WORDS: ReadonlySet<string> = new Set(Object.values(PREFIX_WORDS).flat().map(lower))
const ROUTER_COMMAND_WORDS: ReadonlySet<string> = new Set<string>(ROUTER_COMMANDS)

// The word that selects a profile: its name or one of its aliases (case-insensitive). Null when none matches.
export function profileByWord(resolved: Pick<ResolvedProfiles, 'profiles'>, word: string): ResolvedProfile | null {
  const w = word.toLowerCase()
  for (const p of resolved.profiles.values()) {
    if (p.name === w || p.aliases.includes(w)) return p
  }
  return null
}

// True when the config defines a profile of its own (the implicit claude and opencode ones do not count).
export function hasUserProfiles(resolved: Pick<ResolvedProfiles, 'profiles'>): boolean {
  for (const p of resolved.profiles.values()) if (!p.implicit) return true
  return false
}

// Resolves the profile and backend sets of a validated config. Throws an Error naming the profile, backend or alias at fault.
export function resolveProfiles(cfg: ConfigInput): ResolvedProfiles {
  const backends = new Map<string, ResolvedBackend>()
  const backendCfg = cfg.backends ?? {}
  for (const [name, b] of Object.entries(backendCfg)) backends.set(name, { name, ...b })

  const userProfiles = cfg.profiles ?? {}
  const profiles = new Map<string, ResolvedProfile>()
  for (const [name, p] of Object.entries(userProfiles)) {
    // The built-in names keep their engine: /resume and the defaults look them up by name.
    if ((name === 'claude' || name === 'opencode') && p.engine !== name) throw new Error(`profile "${name}" must use engine ${name}`)
    if (p.backend !== undefined && !backends.has(p.backend)) {
      throw new Error(`profile "${name}": backend "${p.backend}" is not defined in backends`)
    }
    if (p.engine === 'pi' && !p.pi) throw new Error(`profile "${name}": engine pi needs a pi block (baseUrl, contextWindow, maxTokens)`)
    if (p.pi && p.engine !== 'pi') throw new Error(`profile "${name}": the pi block is only for engine pi, not ${p.engine}`)
    if (p.env && p.engine !== 'claude') throw new Error(`profile "${name}": env is only for engine claude, not ${p.engine}`)
    profiles.set(name, {
      name,
      engine: p.engine,
      model: p.model ?? null,
      backend: p.backend ?? null,
      aliases: [...(p.aliases ?? [])],
      quota: p.quota ?? (p.engine === 'claude' ? 'claude' : 'none'),
      env: p.env ?? null,
      pi: p.pi ?? null,
      readOnly: p.readOnly ?? false,
      implicit: false,
    })
  }

  // Words taken by a user profile's name or alias: the implicit opencode profile never takes one of them.
  const taken = new Set<string>()
  for (const p of profiles.values()) {
    taken.add(p.name)
    for (const a of p.aliases) taken.add(a)
  }

  if (!profiles.has('claude')) {
    profiles.set('claude', {
      name: 'claude', engine: 'claude', model: cfg.claudeModel ?? null, backend: null, aliases: [],
      quota: 'claude', env: null, pi: null, readOnly: false, implicit: true,
    })
  }
  if (!profiles.has('opencode')) {
    profiles.set('opencode', {
      name: 'opencode', engine: 'opencode', model: cfg.opencodeModel ?? null, backend: null,
      aliases: taken.has('oc') ? [] : ['oc'], quota: 'none', env: null, pi: null, readOnly: false, implicit: true,
    })
  }

  // Alias checks: against the profile names (implicit ones included), the other aliases, and the built-in words.
  const owner = new Map<string, string>()
  for (const p of profiles.values()) {
    if (p.implicit) continue
    for (const alias of p.aliases) {
      const where = `alias "${alias}" of profile "${p.name}"`
      const prior = owner.get(alias)
      if (prior !== undefined) throw new Error(`${where} is already the alias of profile "${prior}"`)
      const named = profiles.get(alias)
      if (named && named.name !== p.name) throw new Error(`${where} is also the name of profile "${named.name}"`)
      if (BUILT_IN_PREFIX_WORDS.has(lower(alias))) throw new Error(`${where} is a built-in prefix word (to, new, oc, note, ...)`)
      if (ROUTER_COMMAND_WORDS.has(lower(alias))) throw new Error(`${where} is a router command word (/${alias})`)
      owner.set(alias, p.name)
    }
  }

  const defaultName = cfg.defaultProfile ?? cfg.defaultAgent
  if (!profiles.has(defaultName)) throw new Error(`defaultProfile "${defaultName}" is not a profile`)

  return { profiles, backends, defaultName }
}

// The /profiles reply: one line per profile, the default marked. Pure text, no I/O.
// The live state of a backend, as /profiles and /backends show it (the router fills it from a fresh health check).
export type BackendState = { up: boolean; sessions: number; maxSessions: number; startedByStolik: boolean }

// `states` maps a backend name to its state; a profile whose backend has no entry shows no state.
export function profilesText(resolved: ResolvedProfiles, states: Map<string, BackendState> = new Map()): string {
  return [...resolved.profiles.values()]
    .map((p) => {
      const isDefault = p.name === resolved.defaultName ? ' (default)' : ''
      const model = p.model ? `model ${p.model}` : 'engine default'
      const st = p.backend ? states.get(p.backend) : undefined
      const backend = p.backend ? `, backend ${p.backend}${st ? ` (${backendStateText(st)})` : ''}` : ''
      const aliases = p.aliases.length > 0 ? `, aliases ${p.aliases.join(', ')}` : ''
      const readOnly = p.readOnly ? ', read-only' : ''
      return `${p.name}${isDefault}: ${p.engine}, ${model}${backend}${aliases}${readOnly}`
    })
    .join('\n')
}

// "up, 0 sessions, started by stolik" (the words /profiles adds after a backend name).
export function backendStateText(st: BackendState): string {
  const n = st.sessions
  const sessions = `${n} ${n === 1 ? 'session' : 'sessions'}`
  return `${st.up ? 'up' : 'down'}, ${sessions}${st.startedByStolik ? ', started by stolik' : ''}`
}
