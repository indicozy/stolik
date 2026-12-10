// Profiles and backends in config (plan Stage 1): the implicit profiles, the defaults, every load error, and the pure resolver.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, loadTgConfig, parseTgConfig } from '../src/config.ts'
import { profileByWord, resolveProfiles } from '../src/brain/profiles.ts'

const qwenProfile = { engine: 'opencode', model: 'basalt-qwen4/Qwen4 35B A3B', backend: 'basalt-qwen4', aliases: ['qw'] }
const qwenBackend = { start: ['/mnt/ai_models/llm-bench/serve/run-qwen4.sh'], health: 'http://127.0.0.1:8081/v1/models' }

test('profiles: with no keys, claude and opencode are the implicit profiles', () => {
  const r = resolveProfiles(parseTgConfig({}))
  assert.equal(r.defaultName, 'claude')
  assert.deepEqual([...r.profiles.keys()].sort(), ['claude', 'opencode'])
  assert.equal(r.backends.size, 0)
  const claude = r.profiles.get('claude')!
  assert.equal(claude.engine, 'claude')
  assert.equal(claude.model, null)
  assert.equal(claude.quota, 'claude')
  assert.equal(claude.implicit, true)
  const oc = r.profiles.get('opencode')!
  assert.equal(oc.engine, 'opencode')
  assert.equal(oc.model, null)
  assert.deepEqual(oc.aliases, ['oc'])
  assert.equal(oc.quota, 'none')
  assert.equal(oc.implicit, true)
})

test('profiles: the implicit models come from claudeModel and opencodeModel', () => {
  const r = resolveProfiles(parseTgConfig({ claudeModel: 'sonnet', opencodeModel: 'openrouter/qwen/qwen3-coder' }))
  assert.equal(r.profiles.get('claude')!.model, 'sonnet')
  assert.equal(r.profiles.get('opencode')!.model, 'openrouter/qwen/qwen3-coder')
})

test('profiles: defaultAgent opencode makes the opencode profile the default', () => {
  assert.equal(resolveProfiles(parseTgConfig({ defaultAgent: 'opencode' })).defaultName, 'opencode')
})

test('profiles: defaultProfile wins over defaultAgent', () => {
  const r = resolveProfiles(parseTgConfig({ defaultAgent: 'opencode', defaultProfile: 'qwen-local', backends: { 'basalt-qwen4': qwenBackend }, profiles: { 'qwen-local': qwenProfile } }))
  assert.equal(r.defaultName, 'qwen-local')
})

test('profiles: a defaultProfile that names no profile is rejected', () => {
  assert.throws(() => parseTgConfig({ defaultProfile: 'nope' }), /defaultProfile "nope" is not a profile/)
})

test('profiles: a user profile named claude replaces the implicit one', () => {
  const r = resolveProfiles(parseTgConfig({ profiles: { claude: { engine: 'claude', model: 'opus' } } }))
  const claude = r.profiles.get('claude')!
  assert.equal(claude.implicit, false)
  assert.equal(claude.model, 'opus')
})

test('profiles: quota defaults to claude for engine claude and to none otherwise', () => {
  const r = resolveProfiles(parseTgConfig({
    backends: { 'basalt-qwen4': qwenBackend },
    profiles: {
      'my-claude': { engine: 'claude', model: 'sonnet' },
      'my-claude-off': { engine: 'claude', model: 'sonnet', quota: 'none' },
      'qwen-local': qwenProfile,
    },
  }))
  assert.equal(r.profiles.get('my-claude')!.quota, 'claude')
  assert.equal(r.profiles.get('my-claude-off')!.quota, 'none')
  assert.equal(r.profiles.get('qwen-local')!.quota, 'none')
})

test('profiles: a user profile keeps its backend, aliases and env', () => {
  const r = resolveProfiles(parseTgConfig({
    backends: { 'basalt-qwen4': qwenBackend },
    profiles: { 'qwen-local': qwenProfile, 'claude-env': { engine: 'claude', model: 'sonnet', env: { FOO: 'bar' } } },
  }))
  const q = r.profiles.get('qwen-local')!
  assert.equal(q.backend, 'basalt-qwen4')
  assert.deepEqual(q.aliases, ['qw'])
  assert.equal(q.model, 'basalt-qwen4/Qwen4 35B A3B')
  assert.deepEqual(r.profiles.get('claude-env')!.env, { FOO: 'bar' })
})

test('profiles: a backend gets its plan defaults', () => {
  const r = resolveProfiles(parseTgConfig({ backends: { b1: { health: 'http://127.0.0.1:8081/v1/models' } } }))
  assert.deepEqual(r.backends.get('b1'), {
    name: 'b1',
    start: null,
    stop: null,
    health: 'http://127.0.0.1:8081/v1/models',
    launchPrefix: [],
    desk: 'refuse',
    maxSessions: 2,
    graceMinutes: 5,
    startTimeoutSec: 180,
  })
})

test('profiles: a pi profile resolves with its pi block and the block defaults', () => {
  const r = resolveProfiles(parseTgConfig({
    profiles: { 'pi-qwen': { engine: 'pi', model: 'Qwen4 35B A3B', pi: { baseUrl: 'http://127.0.0.1:8081/v1', contextWindow: 131072, maxTokens: 8192 } } },
  }))
  assert.deepEqual(r.profiles.get('pi-qwen')!.pi, { baseUrl: 'http://127.0.0.1:8081/v1', contextWindow: 131072, maxTokens: 8192, apiKeyEnv: null, autoResume: false })
  assert.equal(r.profiles.get('pi-qwen')!.quota, 'none')
})

test('profiles: profileByWord finds a profile by name or alias, ignoring case, and null otherwise', () => {
  const r = resolveProfiles(parseTgConfig({ backends: { 'basalt-qwen4': qwenBackend }, profiles: { 'qwen-local': qwenProfile } }))
  assert.equal(profileByWord(r, 'qw')?.name, 'qwen-local')
  assert.equal(profileByWord(r, 'QWEN-LOCAL')?.name, 'qwen-local')
  assert.equal(profileByWord(r, 'oc')?.name, 'opencode')
  assert.equal(profileByWord(r, 'claude')?.name, 'claude')
  assert.equal(profileByWord(r, 'nobody'), null)
})

test('profiles: the implicit oc alias is dropped when a user profile already takes the word', () => {
  // "oc" is a built-in prefix word, so a user profile may not alias it; the check throws (see below). A user profile named
  // "oc" is allowed as a name and then the implicit opencode profile keeps no alias.
  const r = resolveProfiles(parseTgConfig({ profiles: { oc: { engine: 'claude', model: 'sonnet' } } }))
  assert.deepEqual(r.profiles.get('opencode')!.aliases, [])
  assert.equal(profileByWord(r, 'oc')?.name, 'oc')
})

test('profiles: model text may hold spaces and any printable character', () => {
  const r = parseTgConfig({ profiles: { 'qwen-local': { engine: 'opencode', model: 'basalt-qwen4/Qwen4 35B A3B (fast) #1' } } })
  assert.equal(r.profiles['qwen-local']!.model, 'basalt-qwen4/Qwen4 35B A3B (fast) #1')
})

test('profiles: model text of 200 characters goes, 201 is rejected', () => {
  assert.doesNotThrow(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'a'.repeat(200) } } }))
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'a'.repeat(201) } } }), /profiles\.p\.model/)
})

test('profiles: model text with a control character or empty is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'a\tb' } } }), /control characters/)
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'a\nb' } } }), /control characters/)
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: '' } } }), /profiles\.p\.model/)
})

test('profiles: a profile or backend name outside the pattern is rejected', () => {
  for (const bad of ['Qwen', '-x', 'a_b', 'a'.repeat(33), '']) {
    assert.throws(() => parseTgConfig({ profiles: { [bad]: { engine: 'claude', model: 'x' } } }), /must be 1 to 32/, bad)
    assert.throws(() => parseTgConfig({ backends: { [bad]: {} } }), /must be 1 to 32/, bad)
  }
  assert.doesNotThrow(() => parseTgConfig({ profiles: { ['a'.repeat(32)]: { engine: 'claude', model: 'x' } } }))
})

test('profiles: an unknown engine is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'gpt', model: 'x' } } }), /profiles\.p\.engine/)
})

test('profiles: a profile backend that is not defined is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'opencode', model: 'x/y', backend: 'ghost' } } }), /backend "ghost" is not defined/)
})

test('profiles: engine pi without a pi block is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'pi', model: 'x' } } }), /engine pi needs a pi block/)
})

test('profiles: a pi block on another engine is rejected', () => {
  const pi = { baseUrl: 'http://127.0.0.1:8081/v1', contextWindow: 1, maxTokens: 1 }
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'opencode', model: 'x/y', pi } } }), /pi block is only for engine pi/)
})

test('profiles: env is rejected on a non-claude engine', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'opencode', model: 'x/y', env: { A: 'b' } } } }), /env is only for engine claude/)
})

test('profiles: a backend start must be argv, not a string', () => {
  assert.throws(() => parseTgConfig({ backends: { b: { start: '/bin/run.sh --x' } } }), /backends\.b\.start/)
})

test('profiles: a backend with a bad health URL or a zero maxSessions is rejected', () => {
  assert.throws(() => parseTgConfig({ backends: { b: { health: 'nope' } } }), /backends\.b\.health/)
  assert.throws(() => parseTgConfig({ backends: { b: { maxSessions: 0 } } }), /backends\.b\.maxSessions/)
})

test('profiles: an alias used by two profiles is rejected', () => {
  const profiles = { a: { engine: 'claude', model: 'x', aliases: ['dup'] }, b: { engine: 'claude', model: 'y', aliases: ['dup'] } }
  assert.throws(() => parseTgConfig({ profiles }), /alias "dup" of profile "b" is already the alias of profile "a"/)
})

test('profiles: an alias equal to another profile name is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['b'] }, b: { engine: 'claude', model: 'y' } } }), /also the name of profile "b"/)
  assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['opencode'] } } }), /also the name of profile "opencode"/)
})

test('profiles: an alias that is a built-in prefix word is rejected', () => {
  for (const word of ['to', 'new', 'oc', 'note', 'quick', 'read', 'web', 'search']) {
    assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: [word] } } }), /built-in prefix word/, word)
  }
})

test('profiles: an alias that is a router command word is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['away'] } } }), /router command word \(\/away\)/)
  assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['silent'] } } }), /router command word/)
})

test('profiles: an alias of an unusual shape is rejected by the pattern', () => {
  assert.throws(() => parseTgConfig({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['Two Words'] } } }), /must be 1 to 32/)
})

test('profiles: a bad profile set fails at load with the file named', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stolik-profiles-'))
  try {
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ profiles: { a: { engine: 'claude', model: 'x', aliases: ['new'] } } }))
    assert.throws(() => loadTgConfig(path), (e: unknown) => e instanceof ConfigError && e.message.includes(path) && /built-in prefix word/.test(e.message))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// docs/example-profiles.jsonc is JSON with // comments. Strip the comments outside strings (the URLs contain //), then it
// must load through the config schema and resolve.
function stripJsonComments(src: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (inString) {
      out += c
      if (c === '\\') out += src[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      out += '\n'
    } else {
      out += c
    }
  }
  return out
}

test('profiles: docs/example-profiles.jsonc parses through the schema and resolves', () => {
  const src = readFileSync(new URL('../docs/example-profiles.jsonc', import.meta.url), 'utf8')
  const cfg = parseTgConfig(JSON.parse(stripJsonComments(src)))
  const r = resolveProfiles(cfg)
  assert.equal(r.defaultName, 'claude')
  assert.equal(r.profiles.get('qwen-local')!.engine, 'opencode')
  assert.equal(r.profiles.get('qwen-local')!.quota, 'none')
  assert.equal(r.profiles.get('pi-qwen')!.engine, 'pi')
  assert.equal(r.backends.get('basalt-qwen4')!.maxSessions, 2)
  assert.equal(r.backends.get('basalt-qwen4')!.graceMinutes, 5)
  assert.equal(r.backends.get('basalt-qwen4')!.startTimeoutSec, 180)
  assert.equal(r.backends.get('basalt-qwen4')!.desk, 'refuse')
})

test('profiles: a backend with start and no health URL is rejected (the router cannot tell when it is up)', () => {
  assert.throws(() => parseTgConfig({ backends: { b: { start: ['/bin/run.sh'] } } }), /needs a health URL/)
  assert.doesNotThrow(() => parseTgConfig({ backends: { b: { start: ['/bin/run.sh'], health: 'http://127.0.0.1:8081/v1/models' } } }))
  assert.doesNotThrow(() => parseTgConfig({ backends: { b: { health: null } } }))
})

test('profiles: a health URL or a pi baseUrl that is not http or https is rejected', () => {
  assert.throws(() => parseTgConfig({ backends: { b: { health: 'ftp://127.0.0.1/x' } } }), /backends\.b\.health/)
  assert.throws(() => parseTgConfig({ backends: { b: { health: 'file:///etc/passwd' } } }), /backends\.b\.health/)
  const pi = { contextWindow: 1, maxTokens: 1 }
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'pi', model: 'x', pi: { ...pi, baseUrl: 'file:///x' } } } }), /baseUrl/)
  assert.doesNotThrow(() => parseTgConfig({ profiles: { p: { engine: 'pi', model: 'x', pi: { ...pi, baseUrl: 'https://h.example/v1' } } } }))
})

test('profiles: a claude model that starts with a dash is rejected (it would read as a flag)', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: '--dangerously-skip' } } }), /a claude model must be an alias or id/)
  assert.doesNotThrow(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'claude-sonnet-4-5' } } }))
})

test('profiles: an opencode model without a slash is rejected; spaces after the slash are accepted', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'opencode', model: 'qwen' } } }), /an opencode model must be provider\/model/)
  assert.doesNotThrow(() => parseTgConfig({ profiles: { p: { engine: 'opencode', model: 'basalt-qwen4/Qwen4 35B A3B' } } }))
})

test('profiles: an env key that is not a shell name, or is a STOLIK_ key, is rejected', () => {
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'x', env: { 'A=B': 'x' } } } }), /environment variable name/)
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'x', env: { 'bad-key': 'x' } } } }), /environment variable name/)
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'x', env: { STOLIK_SOCKET: 'x' } } } }), /must not start with STOLIK_/)
  assert.doesNotThrow(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'x', env: { ANTHROPIC_LOG: 'debug' } } } }))
})

test('profiles: readOnly is accepted, defaults to false, and resolves onto the profile', () => {
  const r = resolveProfiles(parseTgConfig({
    profiles: {
      'ro-claude': { engine: 'claude', model: 'sonnet', readOnly: true },
      'rw-claude': { engine: 'claude', model: 'sonnet', readOnly: false },
      'plain-claude': { engine: 'claude', model: 'sonnet' },
    },
  }))
  assert.equal(r.profiles.get('ro-claude')!.readOnly, true)
  assert.equal(r.profiles.get('rw-claude')!.readOnly, false)
  assert.equal(r.profiles.get('plain-claude')!.readOnly, false)
  assert.equal(r.profiles.get('claude')!.readOnly, false, 'the implicit claude profile is writable')
  assert.throws(() => parseTgConfig({ profiles: { p: { engine: 'claude', model: 'x', readOnly: 'yes' } } }))
})

test('profiles: a profile named claude or opencode must keep its engine', () => {
  assert.throws(() => parseTgConfig({ profiles: { claude: { engine: 'pi', model: 'x' } } }), /profile "claude" must use engine claude/)
  assert.throws(() => parseTgConfig({ profiles: { opencode: { engine: 'claude', model: 'x' } } }), /profile "opencode" must use engine opencode/)
  const r = resolveProfiles(parseTgConfig({ profiles: { claude: { engine: 'claude', model: 'x' } } }))
  assert.equal(r.profiles.get('claude')!.engine, 'claude')
  assert.equal(r.profiles.get('claude')!.implicit, false)
})
