// The "📊 Status" button under each answer: where it goes, when it moves, what a tap reads, and the retired "cd:" button.
// Fake ports and the fake clock; the session is a registered channel session.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FakeChat, FakeConn, OWNER, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { transcriptPath } from '../src/adapters/transcripts.ts'
import type { PendingPerm } from '../src/router/shared.ts'
import { STATUS_MAX } from '../src/router/status-text.ts'

const PROJ = '/work/cb/proj'
const PID = 4343
const SID = 'cb-sess-1'
const LABEL = '📊 Status'
const buttonRows = (key: string) => [[{ text: LABEL, data: `st:${key}` }]]

// A router with one channel session in PROJ (pid 4343), spawned by the router unless `spawned: false`.
async function session(opts: { spawned?: boolean; statusButton?: boolean; home?: string } = {}) {
  const h = harness({ statusButton: opts.statusButton, home: opts.home })
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: PID, cwd: PROJ })
  await flush()
  const s = h.router.registry.list()[0]
  s.backendSessionId = SID
  s.spawned = opts.spawned ?? true
  return { ...h, s, conn, name: s.name, key: String(s.key) }
}

const reply = async (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn, text: string) => {
  h.agent.receive(conn, { t: 'reply', reqId: `r-${text}`, text, kind: 'response' })
  await flush()
}
const hook = async (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn, event: string) => {
  h.agent.receive(conn, { t: 'hook', event, claudePid: PID, cwd: PROJ, payload: { session_id: SID, from_channel: false } })
  await flush()
}
const stop = (h: { agent: { receive: (c: FakeConn, m: unknown) => void } }, conn: FakeConn) => hook(h, conn, 'Stop')
const lastId = (h: { chat: FakeChat }) => h.chat.sent.at(-1)!.id
const kb = (h: { chat: FakeChat }) => h.chat.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows }))
const signalsTo = (h: { platform: { signals: Array<{ pid: number; sig: string }> } }) => h.platform.signals.filter((x) => x.pid === PID)
const press = (h: { chat: { callback: (c: any) => Promise<void> } }, data: string, message: unknown, pressId = 'cb-1') =>
  h.chat.callback({ pressId, data, message, from: OWNER, chat: undefined })
// The popup text of the last tap (the Status button no longer sends a message).
const statusText = (h: { chat: FakeChat }) => h.chat.answers.at(-1)?.text ?? ''

test('the button is on the answer as soon as it is sent, also mid-turn', async () => {
  const h = await session()
  await reply(h, h.conn, 'The answer.')
  assert.deepEqual(kb(h), [{ messageId: lastId(h), rows: buttonRows(h.key) }])
})

test('a new message from the owner does not take the button off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await h.chat.inbound(textFrom('one more thing'))
  await flush()
  assert.equal(kb(h).some((k) => k.rows.length === 0), false)
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: buttonRows(h.key) })
})

test('a newer answer moves the button and the older message loses its own', async () => {
  const h = await session()
  await reply(h, h.conn, 'First answer.')
  const first = lastId(h)
  await reply(h, h.conn, 'Second answer.')
  const second = lastId(h)
  assert.deepEqual(kb(h), [
    { messageId: first, rows: buttonRows(h.key) },
    { messageId: first, rows: [] },
    { messageId: second, rows: buttonRows(h.key) },
  ])
})

test('a session opened at the desk gets the button too', async () => {
  const h = await session({ spawned: false })
  await reply(h, h.conn, 'Desk answer.')
  assert.deepEqual(kb(h), [{ messageId: lastId(h), rows: buttonRows(h.key) }])
})

test('statusButton false in the config turns the button off', async () => {
  const h = await session({ statusButton: false })
  await reply(h, h.conn, 'Answer.')
  assert.deepEqual(kb(h), [])
})

test('the state line: idle after a turn, working mid-turn, waiting, closing', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  await press(h, `st:${h.key}`, lastId(h))
  assert.match(statusText(h), /💤 Idle for/)
  await hook(h, h.conn, 'UserPromptSubmit')
  await press(h, `st:${h.key}`, lastId(h), 'cb-2')
  assert.match(statusText(h), /🛠 Working for/)
  h.router.pending.set('perm-open', { session: h.s } as unknown as PendingPerm)
  await press(h, `st:${h.key}`, lastId(h), 'cb-3')
  assert.match(statusText(h), /✋ Waiting for your answer/)
  h.router.pending.clear()
  h.router.closing.add(h.s.key)
  await press(h, `st:${h.key}`, lastId(h), 'cb-4')
  assert.match(statusText(h), /🚪 Closing/)
})

test('a tap reads the session: the history and the busy flag do not change, and a tap sends no chat message', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  await hook(h, h.conn, 'UserPromptSubmit')
  const historyBefore = h.s.history.length
  const sentBefore = h.chat.sent.length
  await press(h, `st:${h.key}`, lastId(h))
  await flush()
  assert.equal(h.s.history.length, historyBefore)
  assert.equal(h.s.inTurn, true)
  assert.equal(h.chat.sent.length, sentBefore)
  assert.equal(h.chat.answers.at(-1)?.id, 'cb-1')
})

test('a real transcript and a helper in a temp home: the status shows the helper and the latest message', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-home-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    const file = transcriptPath(home, PROJ, SID)!
    mkdirSync(join(file.replace(/\.jsonl$/, ''), 'subagents'), { recursive: true })
    writeFileSync(join(file.replace(/\.jsonl$/, ''), 'subagents', 'agent-abc123.jsonl'), '{}\n')
    await press(h, `st:${h.key}`, lastId(h))
    assert.equal(statusText(h), '🛠 1 helper is working\nLast: Answer.')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a tap on a session that is gone says it has ended, and the button goes', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  h.router.registry.remove(h.s.key)
  await press(h, `st:${h.key}`, id, 'cb-gone')
  await flush()
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-gone', text: 'This session has ended.' })
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
})

test('the retired cd: button closes nothing and is taken off', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await stop(h, h.conn)
  await press(h, `cd:${h.key}`, id, 'cb-old')
  await flush()
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-old', text: 'This button is gone. Send /close to close a session.' })
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
  assert.deepEqual(signalsTo(h), [])
})

test('the keyboard edit reaches the inner port through TracedChat and the queued wrapper', async () => {
  const { QueuedChat } = await import('../src/adapters/chat/queued.ts')
  const { OutboundQueues } = await import('../src/brain/outbound-queue.ts')
  const { TracedChat } = await import('../src/router/traced-chat.ts')
  const { FakeQueueClock } = await import('./helpers/queue-clock.ts')
  const inner = new FakeChat()
  const queued = new QueuedChat(inner, '-1001', new OutboundQueues(new FakeQueueClock(), inner.capabilities.rate))
  const chat = new TracedChat(queued, null)
  await chat.editKeyboard(tgMsg(7), buttonRows('k1'))
  assert.deepEqual(inner.keyboards.map((k) => ({ messageId: k.messageId, rows: k.rows })), [{ messageId: tgMsg(7), rows: buttonRows('k1') }])
})

// The transcript and helper files are written now, but the fake clock is in 2023: every file and folder under the temp
// home gets the fake time, so the status reads them as fresh (or old) on the fake clock.
function freshen(home: string, at: number): void {
  const walk = (p: string): void => {
    utimesSync(p, at / 1000, at / 1000)
    if (statSync(p).isDirectory()) for (const n of readdirSync(p)) walk(join(p, n))
  }
  walk(join(home, '.claude'))
}

// Writes the session's transcript (JSONL) under the temp home and returns its path.
function writeTranscript(home: string, lines: unknown[]): string {
  const file = transcriptPath(home, PROJ, SID)!
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  return file
}

// An assistant line with one Bash tool call.
const bashUse = (input: Record<string, string>) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name: 'Bash', input }] },
})

// Writes a helper (subagent) of the session: its transcript file and its meta file.
function writeHelper(home: string, id: string, meta: Record<string, unknown>): void {
  const dir = join(transcriptPath(home, PROJ, SID)!.replace(/\.jsonl$/, ''), 'subagents')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `agent-${id}.jsonl`), '{}\n')
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify(meta))
}

test('a tap mid-turn shows the tool in use, and the same tap when idle shows no Now line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-now-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    writeTranscript(home, [bashUse({ description: 'Run the tests', command: 'npm test' })])
    freshen(home, h.clock.now())
    await hook(h, h.conn, 'UserPromptSubmit')
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /^Now: Bash: Run the tests$/m)
    await stop(h, h.conn)
    await press(h, `st:${h.key}`, lastId(h), 'cb-2')
    assert.doesNotMatch(statusText(h), /Now:/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an idle session with an unfinished helper says one helper is working, without its name', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-helper-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    await stop(h, h.conn)
    writeHelper(home, 'x', { description: 'Build it' })
    freshen(home, h.clock.now())
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /^🛠 1 helper is working$/m)
    assert.doesNotMatch(statusText(h), /Build it/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a helper that finished is not listed: the idle session says idle, with no helpers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-finished-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    await stop(h, h.conn)
    writeHelper(home, 'x', { description: 'Build it', finished: true })
    freshen(home, h.clock.now())
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /💤 Idle/)
    assert.doesNotMatch(statusText(h), /Helpers/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a busy session quiet for over five minutes says how long it has been quiet', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-quiet-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    writeTranscript(home, [bashUse({ command: 'sleep 999' })])
    await hook(h, h.conn, 'UserPromptSubmit')
    freshen(home, h.clock.now())
    h.clock.advance(6 * 60_000)
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /🛠 Working for .*\(quiet for /)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a secret in a tool line of the transcript does not appear in the status text', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-secret-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    writeTranscript(home, [bashUse({ command: 'curl -H "Authorization: SECRET-TOKEN" https://example.test' })])
    freshen(home, h.clock.now())
    await hook(h, h.conn, 'UserPromptSubmit')
    await press(h, `st:${h.key}`, lastId(h))
    assert.match(statusText(h), /Now: Bash: /)
    assert.equal(statusText(h).includes('SECRET-TOKEN'), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('/close <name> takes the status button off and sends SIGTERM to the session', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  const id = lastId(h)
  await h.chat.inbound(textFrom(`/close ${h.name}`))
  await flush()
  assert.deepEqual(kb(h).at(-1), { messageId: id, rows: [] })
  assert.deepEqual(signalsTo(h).filter((x) => x.sig === 'SIGTERM'), [{ pid: PID, sig: 'SIGTERM' }])
})

test('a failed keyboard edit is logged as a status button failure, and the answer still goes out', async () => {
  const h = await session()
  h.chat.keyboardFails = true
  await reply(h, h.conn, 'Answer still goes out.')
  assert.ok(h.logger.lines.some((l) => l.includes('status button failed') && l.includes(h.name)), h.logger.lines.join('\n'))
  assert.ok(h.chat.sent.some((m) => m.text.includes('Answer still goes out.')))
})

test('the status is a popup: the answer carries alert, and the text is the state and the newest answer', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  await stop(h, h.conn)
  await press(h, `st:${h.key}`, lastId(h))
  assert.deepEqual(h.chat.answers.at(-1)?.opts, { alert: true })
  assert.match(statusText(h), /^💤 Idle for .*\nLast: Answer\.$/)
})

test('the popup is at most 200 characters: a long step, a long answer with emoji and three helpers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-long-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, '😀'.repeat(150) + ' the end of a long answer')
    writeTranscript(home, [bashUse({ command: `echo ${'x'.repeat(400)}` })])
    for (const id of ['a1', 'b2', 'c3']) writeHelper(home, id, { description: 'Helper' })
    freshen(home, h.clock.now())
    await hook(h, h.conn, 'UserPromptSubmit')
    await press(h, `st:${h.key}`, lastId(h))
    const text = statusText(h)
    assert.ok(text.length <= STATUS_MAX, `${text.length}: ${text}`)
    assert.doesNotMatch(text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    assert.match(text, /^🛠 Working for .* · 3 helpers$/m)
    assert.match(text, /^Now: Bash: /m)
    assert.match(text, /^Last: 😀/m)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('one helper is singular and two are plural, in the idle line and in the busy line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'status-count-'))
  try {
    const h = await session({ home })
    await reply(h, h.conn, 'Answer.')
    await stop(h, h.conn)
    writeHelper(home, 'a1', { description: 'One' })
    freshen(home, h.clock.now())
    await press(h, `st:${h.key}`, lastId(h))
    assert.equal(statusText(h), '🛠 1 helper is working\nLast: Answer.')
    writeHelper(home, 'b2', { description: 'Two' })
    freshen(home, h.clock.now())
    await press(h, `st:${h.key}`, lastId(h), 'cb-2')
    assert.equal(statusText(h), '🛠 2 helpers are working\nLast: Answer.')
    await hook(h, h.conn, 'UserPromptSubmit')
    freshen(home, h.clock.now())
    await press(h, `st:${h.key}`, lastId(h), 'cb-3')
    assert.match(statusText(h), /^🛠 Working for .+ · 2 helpers$/m)
    assert.doesNotMatch(statusText(h), /· 2 helpers.*·/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a failed popup is logged as a status failure, and no chat message goes out', async () => {
  const h = await session()
  await reply(h, h.conn, 'Answer.')
  h.chat.ackButton = async () => {
    throw new Error('query is too old')
  }
  const sentBefore = h.chat.sent.length
  await press(h, `st:${h.key}`, lastId(h))
  await flush()
  assert.ok(h.logger.lines.some((l) => l.includes('status popup failed') && l.includes(h.name)), h.logger.lines.join('\n'))
  assert.equal(h.chat.sent.length, sentBefore)
})
