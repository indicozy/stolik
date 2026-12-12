// The start spec: Claude Code's argv from a StartSpec, and the opencode model split from a profile's model.
import assert from 'node:assert/strict'
import './helpers/isolate.ts'
import { test } from 'node:test'
import { claudeArgs } from '../src/adapters/agent/claude-code.ts'
import { splitModel } from '../src/adapters/agent/opencode.ts'
import type { StartSpec } from '../src/ports.ts'
import type { ResolvedProfile } from '../src/brain/profiles.ts'

function profile(model: string | null): ResolvedProfile {
  return { name: 'claude', engine: 'claude', model, backend: null, aliases: [], quota: 'claude', env: null, pi: null, readOnly: false, implicit: true }
}

function spec(over: Partial<StartSpec> & { model?: string | null } = {}): StartSpec {
  const { model = null, ...rest } = over
  return { project: 'p', dir: '/x', profile: profile(model), readOnly: false, spawnToken: 't', ...rest }
}

test('claudeArgs: model only', () => {
  assert.deepEqual(claudeArgs(spec({ model: 'opus' })), ['--model', 'opus'])
})

test('claudeArgs: no model and not read-only is empty', () => {
  assert.deepEqual(claudeArgs(spec()), [])
})

test('claudeArgs: read-only uses plan permission mode', () => {
  assert.deepEqual(claudeArgs(spec({ readOnly: true })), ['--permission-mode', 'plan'])
})

test('claudeArgs: model comes before plan mode', () => {
  assert.deepEqual(claudeArgs(spec({ model: 'm', readOnly: true })), ['--model', 'm', '--permission-mode', 'plan'])
})

test('claudeArgs: resume takes only --resume <id>', () => {
  assert.deepEqual(claudeArgs(spec({ model: 'm', readOnly: true, resumeId: 'abc' })), ['--resume', 'abc'])
})

test('opencode splitModel: provider is the part before the first slash, model may contain spaces and slashes', () => {
  assert.deepEqual(splitModel('openrouter/qwen 3/x y'), { providerID: 'openrouter', id: 'qwen 3/x y' })
  assert.equal(splitModel(null), null)
  assert.equal(splitModel('nomodelslash'), null)
})
