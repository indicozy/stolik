// typeCommand with a fake tmux: the prompt line must hold only ❯ (dim hints, SGR codes, NBSP and spaces removed) with the
// input rule under it. Then the text is typed, a 500 ms pause, and Enter. The sleep is recorded in the same call log.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { exactTarget, typeCommand, type Run, type TmuxRun } from '../src/adapters/tmux.ts'

const RULE = '─'.repeat(40)
const IDLE = `\x1b[39m❯\u00a0\x1b[2mWassup, any news\x1b[0m`
const BARE = '\x1b[39m❯\u00a0'
// The development-channels dialog: its ❯ line is not followed by a rule.
const DIALOG = ['WARNING: Loading development channels', '', '❯ 1. I am using this for local development', '  2. Exit'].join('\n')

// A fake tmux. The first capture-pane returns `pane`; the second one (after the text is typed) returns `after`: a string, or
// 'fail' to exit 1. By default it shows the prompt with the typed text and the rule under it, as a real pane would. `sendFail`
// makes send-keys exit 1. `mode` is the pane_in_mode the first display-message reads (default '0', not in a mode); `modeAfter`
// is the one read before Enter; `modeFail` makes display-message exit 1. Every call and every sleep is recorded in `log`, in order.
function fakeTmux(pane: string, opts: { captureFail?: boolean; sendFail?: boolean; after?: string | 'fail'; mode?: string; modeAfter?: string; modeFail?: boolean } = {}) {
  const log: string[] = []
  let typed = ''
  let captures = 0
  let modes = 0
  const run: TmuxRun = async (cmd, args): Promise<Run> => {
    log.push([cmd, ...args].join(' '))
    if (args[0] === 'display-message') {
      modes++
      if (opts.modeFail) return { code: 1, stdout: '', stderr: "can't find pane" }
      return { code: 0, stdout: `${(modes === 1 ? opts.mode : opts.modeAfter ?? opts.mode) ?? '0'}\n`, stderr: '' }
    }
    if (args[0] === 'capture-pane') {
      captures++
      if (opts.captureFail) return { code: 1, stdout: '', stderr: "can't find session: x" }
      if (captures === 1) return { code: 0, stdout: pane, stderr: '' }
      if (opts.after === 'fail') return { code: 1, stdout: '', stderr: "can't find session: x" }
      const out = opts.after ?? `\x1b[39m❯\u00a0\x1b[94m${typed}\x1b[39m\n${RULE}`
      return { code: 0, stdout: out, stderr: '' }
    }
    if (args.includes('-l')) typed = args[args.length - 1]
    if (opts.sendFail) return { code: 1, stdout: '', stderr: 'send failed' }
    return { code: 0, stdout: '', stderr: '' }
  }
  const sleep = async (ms: number) => {
    log.push(`sleep ${ms}`)
  }
  return { log, run, sleep }
}

const enters = (log: string[]) => log.filter((l) => l.endsWith(' Enter')).length

test('an idle prompt (dim hint, SGR, NBSP) is typed into, paused, then Enter is pressed', async () => {
  const f = fakeTmux(`old line\n${IDLE}\n${RULE}\n`)
  const r = await typeCommand('tg-a', 'cache-tax status', { run: f.run, sleep: f.sleep })
  assert.deepEqual(r, { kind: 'sent' })
  const t = exactTarget('tg-a')
  assert.deepEqual(f.log, [
    `tmux display-message -p -t ${t} #{pane_in_mode}`,
    `tmux capture-pane -e -p -t ${t}`,
    `tmux send-keys -t ${t} -l cache-tax status`,
    'sleep 500',
    `tmux capture-pane -e -p -t ${t}`,
    `tmux display-message -p -t ${t} #{pane_in_mode}`,
    `tmux send-keys -t ${t} Enter`,
  ])
})

test('a pane id aims every tmux call at that pane, not the named session', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep, pane: '%24' }), { kind: 'sent' })
  assert.equal(f.log.length, 7)
  assert.ok(f.log.every((l) => l.startsWith('tmux') ? l.includes(' -t %24') : true), f.log.join('\n'))
  assert.equal(f.log.some((l) => l.includes(exactTarget('tg-a'))), false)
})

test('a pane that is in copy-mode is refused before the first capture: nothing typed', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { mode: '1' })
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'copy-mode' })
  assert.deepEqual(f.log, [`tmux display-message -p -t ${exactTarget('tg-a')} #{pane_in_mode}`])
})

test('a pane that enters copy-mode after the text is typed gets no Enter: prompt-changed', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { modeAfter: '1' })
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'prompt-changed' })
  assert.equal(enters(f.log), 0)
  assert.equal(f.log.filter((l) => l.includes('send-keys')).length, 1)
})

test('a failed copy-mode check is failed, nothing typed', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { modeFail: true })
  const r = await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep })
  assert.equal(r.kind, 'failed')
  assert.equal(f.log.some((l) => l.includes('send-keys') || l.includes('capture-pane')), false)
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
  assert.equal(f.log.length, 2, 'the copy-mode check and the capture, nothing else')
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
  assert.equal(enters(f.log), 0)
})

test('the real pane line with the typed command passes the second look, with and without a space before the args', async () => {
  const real = `\x1b[39m❯\u00a0\x1b[94m/keepwarm\x1b[39m 8h\n${RULE}`
  const f = fakeTmux(`${IDLE}\n${RULE}`, { after: real })
  assert.deepEqual(await typeCommand('tg-a', '/keepwarm 8h', { run: f.run, sleep: f.sleep }), { kind: 'sent' })
  assert.equal(enters(f.log), 1)
  const g = fakeTmux(`${IDLE}\n${RULE}`, { after: `\x1b[39m❯\u00a0\x1b[94m/keepwarm \x1b[39mstatus\n${RULE}` })
  assert.deepEqual(await typeCommand('tg-a', '/keepwarm status', { run: g.run, sleep: g.sleep }), { kind: 'sent' })
})

test('a dialog in the second capture gets no Enter', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { after: DIALOG })
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'prompt-changed' })
  assert.equal(enters(f.log), 0)
  assert.equal(f.log.filter((l) => l.includes('send-keys')).length, 1)
})

test('changed text in the second capture gets no Enter', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { after: `\x1b[39m❯\u00a0\x1b[94mother\x1b[39m\n${RULE}` })
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'prompt-changed' })
  assert.equal(enters(f.log), 0)
})

test('a second capture that fails gets no Enter', async () => {
  const f = fakeTmux(`${IDLE}\n${RULE}`, { after: 'fail' })
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'prompt-changed' })
  assert.equal(enters(f.log), 0)
})

test('a dialog in the first capture is still refused, nothing typed', async () => {
  const f = fakeTmux(DIALOG)
  assert.deepEqual(await typeCommand('tg-a', 'x', { run: f.run, sleep: f.sleep }), { kind: 'refused', reason: 'no-prompt' })
  assert.equal(f.log.some((l) => l.includes('send-keys')), false)
})
