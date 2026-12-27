import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('build script: builds into the given folder and writes build-id beside the output', () => {
  const work = mkdtempSync(join(ROOT, 'test', '.tmp-build-'))
  try {
    const out = join(work, 'out')
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs'), out], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(existsSync(join(out, 'router', 'main.js')))
    assert.ok(existsSync(join(out, 'cli', 'stolik.js')))
    assert.equal(statSync(join(out, 'cli', 'stolik.js')).mode & 0o111, 0o111, 'the stolik command can be run')
    assert.ok(existsSync(join(out, 'addons', 'modes', 'stolik-addon.json')))
    assert.ok(existsSync(join(out, 'addons', 'usage-watch', 'check.py')))
    const id = readFileSync(join(out, 'build-id'), 'utf8').trim()
    // git short hash (or "nogit"), optional -dirty, then the build time in ISO form.
    assert.match(id, /^([0-9a-f]{4,}|nogit)(-dirty)? \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
