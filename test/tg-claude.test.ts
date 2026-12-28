// bin/tg-claude, run for real in bash with a fake `claude` on PATH that prints its argv one argument per line.
// Covers the default branch (unchanged) and the self-channel branch (STOLIK_CHANNEL=self).
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const LAUNCHER = join(REPO, 'bin', 'tg-claude')

// A value of undefined in `env` removes that variable for the run.
type RunEnv = Record<string, string | undefined>

function withFakeClaude(fn: (dir: string, run: (args: string[], env?: RunEnv) => string[]) => void): void {
  const dir = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), '.tmp-tgclaude-'))
  try {
    writeFileSync(join(dir, 'claude'), '#!/bin/sh\nprintf "%s\\n" "$@"\n')
    chmodSync(join(dir, 'claude'), 0o755)
    // The launcher asks uname for the OS; FAKE_UNAME (Darwin, Linux) picks the answer.
    writeFileSync(join(dir, 'uname'), '#!/bin/sh\nprintf "%s\\n" "${FAKE_UNAME:-Linux}"\n')
    chmodSync(join(dir, 'uname'), 0o755)
    const runtime = join(dir, 'runtime')
    mkdirSync(runtime)
    // The cwd defaults to the fake folder, whose parents hold no .mcp.json. Node is put on PATH (after dir, so a
    // fake node in dir wins) because the launcher starts the channel through tg-plugin-node.
    const run = (args: string[], env: RunEnv = {}, cwd: string = dir): string[] => {
      const full: RunEnv = {
        PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, XDG_RUNTIME_DIR: runtime, ...env,
      }
      for (const [k, v] of Object.entries(full)) if (v === undefined) delete full[k]
      const out = execFileSync(LAUNCHER, args, { encoding: 'utf8', env: full as Record<string, string>, cwd })
      return out.split('\n').slice(0, -1)
    }
    fn(dir, run)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('tg-claude default: loads the user-scope server:stolik, unchanged', () => {
  withFakeClaude((dir, run) => {
    assert.deepEqual(run(['--model', 'haiku']), ['--dangerously-load-development-channels', 'server:stolik', '--model', 'haiku'])
    // The router's default socket is not a reason to switch.
    const defaultSock = join(dir, 'runtime', 'stolik.sock')
    assert.deepEqual(run([], { STOLIK_SOCKET: defaultSock }).slice(0, 2), ['--dangerously-load-development-channels', 'server:stolik'])
    // STOLIK_CHANNEL with another value is not the self channel either.
    assert.equal(run([], { STOLIK_CHANNEL: 'other' })[1], 'server:stolik')
  })
})

test('tg-claude: a non-default STOLIK_SOCKET alone does not pick the self channel (only STOLIK_CHANNEL=self does)', () => {
  withFakeClaude((_dir, run) => {
    const argv = run([], { STOLIK_SOCKET: '/run/user/1000/stolik.sock' })
    assert.deepEqual(argv.slice(0, 2), ['--dangerously-load-development-channels', 'server:stolik'])
  })
})

test('tg-claude self (STOLIK_CHANNEL=self with a socket): inline mcp config for stolik only', () => {
  withFakeClaude((_dir, run) => {
    const sock = '/run/user/1000/stolik.sock'
    const argv = run(['--model', 'haiku'], { STOLIK_CHANNEL: 'self', STOLIK_SOCKET: sock })
    assert.equal(argv[0], '--mcp-config')
    const cfg = JSON.parse(argv[1])
    assert.deepEqual(Object.keys(cfg.mcpServers), ['stolik'])
    const s = cfg.mcpServers['stolik']
    assert.equal(s.command, join(REPO, 'bin', 'tg-plugin-node'))
    assert.deepEqual(s.args, [join(REPO, 'dist', 'channel.js')])
    assert.deepEqual(s.env, { STOLIK_SOCKET: sock, MCP_PROTOCOL_NEGOTIATION: 'legacy' })
    // No project .mcp.json here, so no --settings and no strict flag.
    assert.deepEqual(argv.slice(2), [
      '--dangerously-load-development-channels', 'server:stolik', '--model', 'haiku',
    ])
    assert.equal(argv.filter((a) => a.startsWith('server:')).length, 1)
  })
})

test('tg-claude self (STOLIK_CHANNEL=self, no socket): the channel finds its own default socket', () => {
  withFakeClaude((_dir, run) => {
    const argv = run([], { STOLIK_CHANNEL: 'self' })
    const s = JSON.parse(argv[1]).mcpServers['stolik']
    assert.deepEqual(s.env, { MCP_PROTOCOL_NEGOTIATION: 'legacy' })
    assert.equal(argv[2], '--dangerously-load-development-channels')
    assert.equal(argv[3], 'server:stolik')
  })
})

test('tg-claude self: JSON-escapes a socket path with quotes and backslashes', () => {
  withFakeClaude((_dir, run) => {
    const sock = '/run/user/1000/odd "name"\\x.sock'
    const s = JSON.parse(run([], { STOLIK_CHANNEL: 'self', STOLIK_SOCKET: sock })[1]).mcpServers['stolik']
    assert.equal(s.env.STOLIK_SOCKET, sock)
  })
})

test('tg-claude self: management and print subcommands still pass through unchanged', () => {
  withFakeClaude((_dir, run) => {
    const env = { STOLIK_CHANNEL: 'self' }
    assert.deepEqual(run(['mcp', 'list'], env), ['mcp', 'list'])
    assert.deepEqual(run(['-p', 'hi'], env), ['-p', 'hi'])
  })
})

test('tg-claude self: plugin mode is not used on the self branch (the self channel wins)', () => {
  withFakeClaude((_dir, run) => {
    const argv = run([], { STOLIK_CHANNEL: 'self', STOLIK_PLUGIN: '1' })
    assert.equal(argv[0], '--mcp-config')
    assert.equal(argv.some((a) => a.startsWith('plugin:')), false)
  })
})


// The self branch with a fake project folder as cwd. Returns the argv of the claude run.
const SELF = { STOLIK_CHANNEL: 'self' }
const MCP_FILE = JSON.stringify({ mcpServers: { slack: { command: 'x' }, discord: { command: 'y' } } })

function settingsValue(argv: string[]): string | undefined {
  const i = argv.indexOf('--settings')
  return i === -1 ? undefined : argv[i + 1]
}

test('tg-claude self: an undecided project server gets --settings that switches it off', () => {
  withFakeClaude((dir, run) => {
    const proj = join(dir, 'proj')
    mkdirSync(proj)
    writeFileSync(join(proj, '.mcp.json'), MCP_FILE)
    const argv = run([], SELF, proj)
    assert.deepEqual(JSON.parse(settingsValue(argv) ?? 'null'), { disabledMcpjsonServers: ['discord', 'slack'] })
    assert.equal(argv[0], '--mcp-config')
    assert.equal(argv[2], '--settings')
    assert.equal(argv.includes('--strict-mcp-config'), false)
  })
})

test('tg-claude self: a server approved in each of the four sources gets no --settings', () => {
  withFakeClaude((dir, run) => {
    const proj = join(dir, 'proj')
    mkdirSync(join(proj, '.claude'), { recursive: true })
    writeFileSync(join(proj, '.mcp.json'), MCP_FILE)
    const approve = { enabledMcpjsonServers: ['slack'], disabledMcpjsonServers: ['discord'] }
    const cases: [string, () => void][] = [
      ['projects[cwd] in .claude.json', () => writeFileSync(join(dir, '.claude.json'), JSON.stringify({ projects: { [proj]: approve } }))],
      ['user settings.json', () => { mkdirSync(join(dir, '.claude')); writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(approve)) }],
      ['project settings.json', () => writeFileSync(join(proj, '.claude', 'settings.json'), JSON.stringify(approve))],
      ['project settings.local.json', () => writeFileSync(join(proj, '.claude', 'settings.local.json'), JSON.stringify(approve))],
    ]
    for (const [name, setup] of cases) {
      setup()
      const argv = run([], SELF, proj)
      assert.equal(settingsValue(argv), undefined, `no --settings when decided in ${name}`)
      assert.equal(argv.includes('--strict-mcp-config'), false, name)
      rmSync(join(dir, '.claude.json'), { force: true })
      rmSync(join(dir, '.claude'), { recursive: true, force: true })
      rmSync(join(proj, '.claude'), { recursive: true, force: true })
      mkdirSync(join(proj, '.claude'))
    }
  })
})

test('tg-claude self: enableAllProjectMcpServers decides every server (no --settings)', () => {
  withFakeClaude((dir, run) => {
    const proj = join(dir, 'proj')
    mkdirSync(join(proj, '.claude'), { recursive: true })
    writeFileSync(join(proj, '.mcp.json'), MCP_FILE)
    writeFileSync(join(proj, '.claude', 'settings.local.json'), JSON.stringify({ enableAllProjectMcpServers: true }))
    assert.equal(settingsValue(run([], SELF, proj)), undefined)
  })
})

test("tg-claude self: a parent folder's .mcp.json counts", () => {
  withFakeClaude((dir, run) => {
    const proj = join(dir, 'proj')
    const sub = join(proj, 'sub', 'deeper')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { discord: { command: 'y' } } }))
    assert.deepEqual(JSON.parse(settingsValue(run([], SELF, sub)) ?? 'null'), { disabledMcpjsonServers: ['discord'] })
  })
})

test('tg-claude self: a failing helper starts the session strict (no usable node)', () => {
  withFakeClaude((dir, run) => {
    // A node in dir comes first on PATH and fails, so the helper exits non-zero.
    writeFileSync(join(dir, 'node'), '#!/bin/sh\nexit 3\n')
    chmodSync(join(dir, 'node'), 0o755)
    const proj = join(dir, 'proj')
    mkdirSync(proj)
    writeFileSync(join(proj, '.mcp.json'), MCP_FILE)
    const argv = run(['--model', 'haiku'], SELF, proj)
    assert.equal(settingsValue(argv), undefined)
    assert.deepEqual(argv.slice(2), [
      '--strict-mcp-config', '--dangerously-load-development-channels', 'server:stolik', '--model', 'haiku',
    ])
  })
})
