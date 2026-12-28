// sendKeepwarm with a fake tmux and a fake clock: the answer is read from the transcript bytes added after the command is
// typed. The fake run and sleep write into a temp home, never ~/.claude or a real tmux.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sendKeepwarm, type KeepwarmOutcome } from '../src/adapters/keepwarm.ts'
import { transcriptPath } from '../src/adapters/transcripts.ts'
import { processComm } from '../src/adapters/platform/process.ts'
import type { Run, TmuxRun } from '../src/adapters/tmux.ts'

const SID = 'sess-1'
const CWD = '/work/proj'
const RULE = '─'.repeat(40)
const IDLE = `\x1b[39m❯\u00a0\x1b[2mWassup\x1b[0m\n${RULE}\n`
const ANSWER = (text: string) =>
  JSON.stringify({ type: 'system', subtype: 'local_command', content: `<local-command-stdout>${text}</local-command-stdout>` }) + '\n'

// A temp home with the transcript in place, a fake tmux (pane idle unless `pane` says otherwise), and a fake clock. `onSleep`
// runs on each poll sleep, with the call count, so a test can write to the transcript.
function setup(opts: { pane?: string; after?: string; sendFail?: boolean; onSleep?: (n: number, file: string) => void; initial?: string; mode?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'keepwarm-send-'))
  const file = transcriptPath(home, CWD, SID) as string
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, opts.initial ?? '')
  let clock = 0
  let polls = 0
  const calls: string[] = []
  let typed: string | null = null
  let captures = 0
  const run: TmuxRun = async (cmd, args): Promise<Run> => {
    calls.push([cmd, ...args].join(' '))
    if (args[0] === 'capture-pane') {
      captures++
      // After the text is typed, the prompt shows it, as a real pane would.
      if (captures > 1 && opts.after !== undefined) return { code: 0, stdout: opts.after, stderr: '' }
      if (captures > 1 && typed !== null) return { code: 0, stdout: `\x1b[39m❯\u00a0${typed}\n${RULE}\n`, stderr: '' }
      return { code: 0, stdout: opts.pane ?? IDLE, stderr: '' }
    }
    if (args[0] === 'display-message') return { code: 0, stdout: `${opts.mode ?? '0'}\n`, stderr: '' }
    if (opts.sendFail) return { code: 1, stdout: '', stderr: 'boom' }
    if (args.includes('-l')) typed = args[args.length - 1]
    return { code: 0, stdout: '', stderr: '' }
  }
  const sleep = async (ms: number) => {
    clock += ms
    if (ms === 250) {
      polls++
      opts.onSleep?.(polls, file)
    }
  }
  const now = () => clock
  const send = (command = 'cache-tax status') =>
    sendKeepwarm(home, { tmux: 'tg-a', cwd: CWD, sessionId: SID }, command, { run, sleep, now })
  return { home, file, calls, send, polls: () => polls, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

// A sleeping process whose executable is named claude (a link to sleep), so its comm reads 'claude'. The caller stops it.
async function spawnClaude(dir: string): Promise<ChildProcess> {
  mkdirSync(dir, { recursive: true })
  const link = join(dir, 'claude')
  symlinkSync('/bin/sleep', link)
  const child = spawn(link, ['60'], { stdio: 'ignore' })
  for (let i = 0; i < 300 && processComm(child.pid as number) !== 'claude'; i++) await new Promise((r) => setTimeout(r, 10))
  return child
}

test('the answer added after the command is returned without the tags and the cache-tax prefix', async () => {
  const t = setup({ initial: ANSWER('cache-tax: old one'), onSleep: (n, f) => n === 2 && appendFileSync(f, ANSWER('cache-tax: 3 warm, 5m left')) })
  try {
    const r: KeepwarmOutcome = await t.send()
    assert.deepEqual(r, { kind: 'answered', text: '3 warm, 5m left' })
    assert.ok(t.calls.some((c) => c.endsWith('-l cache-tax status')))
  } finally {
    t.cleanup()
  }
})

test('an answer that was already in the transcript is not taken', async () => {
  const t = setup({ initial: ANSWER('cache-tax: stale') })
  try {
    assert.deepEqual(await t.send(), { kind: 'no-answer' })
  } finally {
    t.cleanup()
  }
})

test('a partial last line is ignored until it is complete', async () => {
  const line = ANSWER('cache-tax: done').slice(0, -1)
  const t = setup({
    onSleep: (n, f) => {
      if (n === 1) appendFileSync(f, line)
      if (n === 3) appendFileSync(f, '\n')
    },
  })
  try {
    assert.deepEqual(await t.send(), { kind: 'answered', text: 'done' })
  } finally {
    t.cleanup()
  }
  const u = setup({ onSleep: (n, f) => n === 1 && appendFileSync(f, line) })
  try {
    assert.deepEqual(await u.send(), { kind: 'no-answer' })
  } finally {
    u.cleanup()
  }
})

test('a local command answer that is not cache-tax is not taken', async () => {
  const t = setup({ onSleep: (n, f) => n === 1 && appendFileSync(f, ANSWER('something else') + JSON.stringify({ type: 'user' }) + '\n') })
  try {
    assert.deepEqual(await t.send(), { kind: 'no-answer' })
  } finally {
    t.cleanup()
  }
})

test('no answer within 5 s is no-answer, after 20 polls of 250 ms', async () => {
  const t = setup()
  try {
    assert.deepEqual(await t.send(), { kind: 'no-answer' })
    assert.equal(t.polls(), 20)
  } finally {
    t.cleanup()
  }
})

test('a prompt that changed after typing is refused as prompt-changed, no Enter, and the answer is not read', async () => {
  const t = setup({ after: `\x1b[39m❯\u00a0\x1b[94mopen\x1b[39m\n${RULE}\n`, onSleep: (n, f) => n === 1 && appendFileSync(f, ANSWER('cache-tax: late')) })
  try {
    assert.deepEqual(await t.send(), { kind: 'refused', reason: 'prompt-changed' })
    assert.equal(t.calls.some((c) => c.endsWith(' Enter')), false)
  } finally {
    t.cleanup()
  }
})

test('a refused or failed typing is passed through, and nothing is read', async () => {
  const busy = setup({ pane: `❯ draft\n${RULE}\n` })
  try {
    assert.deepEqual(await busy.send(), { kind: 'refused', reason: 'unsent-text' })
  } finally {
    busy.cleanup()
  }
  const noPrompt = setup({ pane: 'output only\n' })
  try {
    assert.deepEqual(await noPrompt.send(), { kind: 'refused', reason: 'no-prompt' })
  } finally {
    noPrompt.cleanup()
  }
  const failed = setup({ sendFail: true })
  try {
    const r = await failed.send()
    assert.equal(r.kind, 'failed')
  } finally {
    failed.cleanup()
  }
})

test('no session id means no transcript, so nothing is typed', async () => {
  const t = setup()
  try {
    const r = await sendKeepwarm(t.home, { tmux: 'tg-a', cwd: CWD, sessionId: null }, 'x', { run: async () => ({ code: 0, stdout: IDLE, stderr: '' }) })
    assert.equal(r.kind, 'failed')
  } finally {
    t.cleanup()
  }
})

test('a throwing tmux never escapes: failed', async () => {
  const r = await sendKeepwarm('/nonexistent-home', { tmux: 'tg-a', cwd: CWD, sessionId: SID }, 'x', {
    run: async () => {
      throw new Error('spawn exploded')
    },
    sleep: async () => {},
  })
  assert.deepEqual(r, { kind: 'failed', error: 'spawn exploded' })
})

test('the pane id of the session\'s live claude file aims every tmux call at that pane', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'keepwarm-bin-'))
  const claude = await spawnClaude(bin)
  const t = setup()
  try {
    const dir = join(t.home, '.claude', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${claude.pid}.json`), JSON.stringify({ pid: claude.pid, sessionId: SID, tmux: 'tg-a:@24.%24' }))
    assert.equal((await t.send()).kind, 'no-answer')
    assert.ok(t.calls.length > 0 && t.calls.every((c) => !c.startsWith('tmux') || c.includes(' -t %24')), t.calls.join('\n'))
    assert.equal(t.calls.some((c) => c.includes('=tg-a:')), false)
  } finally {
    claude.kill()
    rmSync(bin, { recursive: true, force: true })
    t.cleanup()
  }
})

test('a copy-mode pane is refused with nothing typed and no answer read', async () => {
  const t = setup({ mode: '2' })
  try {
    assert.deepEqual(await t.send(), { kind: 'refused', reason: 'copy-mode' })
    assert.equal(t.calls.some((c) => c.includes('send-keys')), false)
  } finally {
    t.cleanup()
  }
})
