// typeCommand with a fake tmux: the prompt line must hold only ❯ (dim hints, SGR codes, NBSP and spaces removed) with the
// input rule under it. Then the text is typed, a 500 ms pause, and Enter. The sleep is recorded in the same call log.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exactTarget, typeCommand, type Run, type TmuxRun } from '../src/adapters/tmux.ts'

const RULE = '─'.repeat(40)
const IDLE = `\x1b[39m❯\u00a0\x1b[2mWassup, any news\x1b[0m`
const BARE = '\x1b[39m❯\u00a0'

// A fake tmux whose capture-pane returns `pane`; `captureFail` and `sendFail` make those commands exit 1. Every call and
// every sleep is recorded in `log`, in order.
function fakeTmux(pane: string, opts: { captureFail?: boolean; sendFail?: boolean } = {}) {
  const log: string[] = []
  const run: TmuxRun = async (cmd, args): Promise<Run> => {
    log.push([cmd, ...args].join(' '))
    if (args[0] === 'capture-pane') {
      if (opts.captureFail) return { code: 1, stdout: '', stderr: "can't find session: x" }
      return { code: 0, stdout: pane, stderr: '' }
    }
    if (opts.sendFail) return { code: 1, stdout: '', stderr: 'send failed' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const sleep = async (ms: number) => {
    log.push(`sleep ${ms}`)
  }
  return { log, run, sleep }
}

test('an idle prompt (dim hint, SGR, NBSP) is typed into, paused, then Enter is pressed', async () => {
  const f = fakeTmux(`old line\n${IDLE}\n${RULE}\n`)
  const r = await typeCommand('tg-a', 'cache-tax status', { run: f.run, sleep: f.sleep })
  assert.deepEqual(r, { kind: 'sent' })
  const t = exactTarget('tg-a')
  assert.deepEqual(f.log, [
    `tmux capture-pane -e -p -t ${t}`,
    `tmux send-keys -t ${t} -l cache-tax status`,
    'sleep 500',
    `tmux send-keys -t ${t} Enter`,
  ])
})

test('a prompt with only ❯ and NBSP is idle too', async () => {
  const f = fakeTmux(`${BARE}\n${RULE}`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'sent' })
})

test('a dim run ended by ESC[22m is removed, and SGR codes around it too', async () => {
  const f = fakeTmux(`\x1b[1m❯\x1b[22m \x1b[2mhint text\x1b[22m\n\x1b[2m${RULE}\x1b[0m`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'sent' })
})

test('the last ❯ line is the one that counts', async () => {
  const f = fakeTmux(`❯ half typed earlier\n${RULE}\nanswer\n${IDLE}\n${RULE}`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'sent' })
})

test('text left on the prompt line is refused as unsent-text, nothing is typed', async () => {
  const f = fakeTmux(`❯ draft message\n${RULE}`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'unsent-text' })
  assert.equal(f.log.some((l) => l.includes('send-keys')), false)
})

test('no ❯ line is refused as no-prompt', async () => {
  const f = fakeTmux(`just output\nmore output\n${RULE}`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'no-prompt' })
  assert.equal(f.log.length, 1)
})

test('a ❯ line whose next line is not a rule is refused as no-prompt', async () => {
  const f = fakeTmux(`${IDLE}\nnot a rule`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'no-prompt' })
})

test('a ❯ line with nothing under it is refused as no-prompt', async () => {
  const f = fakeTmux(IDLE)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'no-prompt' })
})

test('a failed capture is failed with the tmux error', async () => {
  const f = fakeTmux('', { captureFail: true })
  const r = await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep })
  assert.deepEqual(r, { kind: 'failed', error: "can't find session: x" })
})

test('a failed send-keys is failed, and Enter is not pressed', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { sendFail: true })
  const r = await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep })
  assert.equal(r.kind, 'failed')
  assert.equal(f.log.some((l) => l.endsWith(' Enter')), false)
})
