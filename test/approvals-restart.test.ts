// Config `buttons: "durable"` (step 12b): a permission prompt is a row of the message store, so a new router on the same
// file still knows what the prompt showed. The safety rules: a verdict goes only to the process that asked, only for the
// request that was shown, only while it has not expired (counted from the request, not from the restart), and never by
// itself. A question or a plan approval cannot be answered after a restart: its message says so at the start.
import './helpers/isolate.ts'
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { markerPath, pendingDir } from '../src/adapters/hooks/pending-marker.ts'
import { BRIDGE_RESTART_TEXT, PERMISSION_MORE_REFUSAL, PERMISSION_REDACTED_REFUSAL, PERMISSION_TTL_MS } from '../src/brain/approvals.ts'
import { callKey } from '../src/brain/posttool.ts'
import { next } from '../src/brain/inbox.ts'
import type { ButtonRow, MessagesStore } from '../src/brain/messages-types.ts'
import { setLocked } from '../src/router/handlers/socket.ts'
import { stripStaleKeyboards } from '../src/router/handlers/timers.ts'
import { makeIntake, type IntakeMode } from '../src/router/intake.ts'
import { GONE_TEXT, NOT_BACK_TEXT, NOT_SHOWN_TEXT, QUESTION_AT_DESK_TEXT, settleOrphans } from '../src/router/perm-rows.ts'
import { SWEEP_MS } from '../src/router/shared.ts'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'

const HOME = process.env.HOME ?? '/home'
const PROJ = `${HOME}/proj-perm`
const PROJ2 = `${HOME}/proj-perm-two`
const MINUTE = 60_000
const PID = 4242
const HANDLED = 'Already handled.'
const OVER = 'Expired or already answered.'
const INPUT = '{"command":"ls"}'

let runs = 0
const QUESTION = {
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which db?', header: 'Database', multiSelect: false, options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
}
type HarnessOpts = NonNullable<Parameters<typeof harness>[0]>
type H = Awaited<ReturnType<typeof run>>
const newStore = (redact?: (t: string) => string): MessagesStore => openMessages(':memory:', { next, ...(redact ? { redact } : {}) })

// A store in a file: a clean stop closes the store, and the next router opens the file again. The folder goes after the test.
const storeDirs: string[] = []
function fileStore(): () => MessagesStore {
  const dir = mkdtempSync(join(tmpdir(), 'perm-'))
  storeDirs.push(dir)
  return () => openMessages(dir, { next })
}
afterEach(() => {
  for (const dir of storeDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// One router on the store. `at`: the clock of the run before, so that time goes on over the restart.
async function run(s: MessagesStore, opts: { buttons?: 'memory' | 'durable' | null; mode?: IntakeMode; at?: number; harness?: Partial<HarnessOpts>; locked?: () => boolean } = {}) {
  let now = (): number => opts.at ?? 0
  const intake = makeIntake(s, { now: () => now(), log: () => {}, notice: () => {}, alert: () => {}, fatal: () => {}, locked: opts.locked ?? (() => false) }, opts.mode ?? 'keep')
  const buttons = opts.buttons === null ? {} : { buttons: opts.buttons ?? ('durable' as const) }
  const h = harness({ intake, ...buttons, ...opts.harness })
  if (opts.at !== undefined && opts.at > h.clock.now()) (h.clock as unknown as { t: number }).t = opts.at
  now = () => h.clock.now()
  for (const d of [PROJ, PROJ2]) {
    h.platform.dirs.add(d)
    h.agent.trusted.add(d)
  }
  h.chat.uniqueKeys = true
  // The chat numbers its messages on: a new router does not start at 1 again.
  ;(h.chat as unknown as { nextId: number }).nextId = 100 * runs++ + 1
  h.platform.away = true
  await h.router.start()
  await flush()
  return { ...h, intake }
}
// The next router on the same store, later by `ms` (a kill: the one before is just left).
const restart = (s: MessagesStore, before: H, ms = 5_000, opts: Parameters<typeof run>[1] = {}): Promise<H> => run(s, { ...opts, at: before.clock.now() + ms })

async function connect(h: H, pid = PID, cwd = PROJ): Promise<FakeConn> {
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: pid, cwd })
  await flush()
  assert.ok(h.router.registry.list().find(x => x.pid === pid), `the session of pid ${pid} is registered`)
  return conn
}
async function ask(h: H, conn: FakeConn, requestId = 'abcde', over: { description?: string; input_preview?: string } = {}): Promise<H['chat']['sent'][number]> {
  h.agent.receive(conn, { t: 'permission_request', request_id: requestId, tool_name: 'Bash', description: 'run', input_preview: INPUT, ...over })
  await flush()
  const prompt = [...h.chat.sent].reverse().find(m => m.opts?.perm?.requestId === requestId)
  assert.ok(prompt, `the prompt went out: ${JSON.stringify(h.chat.texts())}`)
  return prompt
}
// A session with one open prompt, in a first router.
async function prompted(s: MessagesStore, opts: Parameters<typeof run>[1] = {}, over: Parameters<typeof ask>[3] = {}) {
  const h = await run(s, opts)
  const conn = await connect(h)
  const prompt = await ask(h, conn, 'abcde', over)
  return { h, conn, prompt }
}
let presses = 0
async function tap(h: H, data: string, message: unknown, from?: string): Promise<string | undefined> {
  const before = h.chat.answers.length
  await h.chat.callback({ pressId: `p${++presses}`, data, message: message as never, from: (from ?? h.router.ownerId) as never })
  await flush()
  return h.chat.answers[before]?.text
}
async function pass(h: H, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 500) {
    h.clock.advance(Math.min(500, left))
    await flush()
  }
}
const permRows = (s: MessagesStore): ButtonRow[] => (s as unknown as { db: { prepare(q: string): { all(): Array<{ ref: string }> } } }).db
  .prepare("SELECT ref FROM buttons WHERE kind = 'perm' ORDER BY id").all().map(r => s.buttonBy('perm', r.ref)).filter((b): b is ButtonRow => b !== null)
const askRows = (s: MessagesStore): ButtonRow[] => (s as unknown as { db: { prepare(q: string): { all(): Array<{ ref: string }> } } }).db
  .prepare("SELECT ref FROM buttons WHERE kind = 'ask' ORDER BY id").all().map(r => s.buttonBy('ask', r.ref)).filter((b): b is ButtonRow => b !== null)
const lastEdit = (h: H, id: unknown): string | undefined => h.chat.edits.filter(e => e.messageId === id).at(-1)?.text
const keyboardGone = (h: H, id: unknown): boolean => {
  const perm = h.chat.permEdits.filter(e => e.messageId === id).at(-1)
  const rows = h.chat.rowEdits.filter(e => e.messageId === id).at(-1)
  return (perm !== undefined && perm.perm === null) || (rows !== undefined && rows.rows.length === 0)
}
function markerDir(): string {
  rmSync(pendingDir(), { recursive: true, force: true })
  return pendingDir()
}

// ---------- the approval after a restart ----------

test('an approval made before a restart: the session registers again as the same process, Allow sends one verdict; a second tap is too late', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  assert.equal(permRows(s).length, 1)
  assert.equal(permRows(s)[0]?.state, 'live')

  const h = await restart(s, first)
  await connect(h)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'Sent: allow')
  assert.deepEqual(h.agent.permissions.map(p => [p.requestId, p.behavior]), [['abcde', 'allow']])
  assert.equal(h.agent.permissions[0]?.key, h.router.registry.list().find(x => x.pid === PID)?.key)
  assert.match(lastEdit(h, prompt.id) ?? '', /Sent: allow$/)
  assert.equal(keyboardGone(h, prompt.id), true)
  assert.equal(permRows(s)[0]?.state, 'done')
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), OVER)
  assert.equal(h.agent.permissions.length, 1)
  assert.deepEqual(first.agent.permissions, [])
})

test('a tap before the session is back says so and the button stays live; once it is back the tap works', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), NOT_BACK_TEXT)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), NOT_BACK_TEXT)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'live')
  assert.equal(keyboardGone(h, prompt.id), false, 'the buttons stay')
  await pass(h, 3 * SWEEP_MS)
  assert.equal(permRows(s)[0]?.state, 'live', 'a sweep does not end it while its process lives')
  await connect(h)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), 'Sent: deny')
  assert.deepEqual(h.agent.permissions.map(p => p.behavior), ['deny'])
})

test('the session is gone after the restart: the tap says so, the buttons go away, the row is void and nobody gets a verdict', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  h.platform.dead.add(PID)
  // A session in the same folder is not the process that asked.
  await connect(h, 5151, PROJ)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), GONE_TEXT)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'void')
  assert.equal(keyboardGone(h, prompt.id), true)
  assert.match(lastEdit(h, prompt.id) ?? '', new RegExp(GONE_TEXT.replace(/\./g, '\\.')))
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER)
})

test('another process with the same pid (another start time) never gets the verdict', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  h.platform.starts.set(PID, 'another-start')
  await connect(h)
  assert.equal(permRows(s)[0]?.state, 'void', 'over as soon as the other process registers')
  assert.ok((lastEdit(h, prompt.id) ?? '').endsWith(GONE_TEXT))
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER)
  assert.deepEqual(h.agent.permissions, [])
})

test('another process took the pid and has not registered: the tap says the request is over', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  // After the start looked: the pid is another process now.
  h.platform.starts.set(PID, 'another-start')
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), GONE_TEXT)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'void')
})

test('a session in the same folder with another pid is never taken for the one that asked', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await connect(h, 5151, PROJ)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), NOT_BACK_TEXT, 'the process that asked still lives and is not back')
  assert.deepEqual(h.agent.permissions, [])
})

test('the same request id from another session: the old prompt is ended and never answered, the new one goes to its own session', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  const other = await connect(h, 5151, PROJ2)
  const fresh = await ask(h, other, 'abcde')
  assert.notEqual(fresh.id, prompt.id)
  assert.deepEqual(permRows(s).map(b => b.state), ['void', 'live'])
  assert.equal(keyboardGone(h, prompt.id), true, 'the old prompt lost its buttons')
  // The session that asked first comes back: its request is over.
  await connect(h)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER, 'a tap on the old prompt is not a verdict for the new request')
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(await tap(h, 'perm:allow:abcde', fresh.id), 'Sent: allow')
  assert.deepEqual(h.agent.permissions.map(p => p.key), [h.router.registry.list().find(x => x.pid === 5151)?.key])
})

test('Allow on a text that was not shown in full is refused after a restart as before it; See more then shows it and Allow works', async () => {
  const s = newStore()
  const long = JSON.stringify({ command: 'echo ' + 'x'.repeat(900) })
  const { h: first, prompt } = await prompted(s, {}, { input_preview: long })
  assert.equal(prompt.opts?.perm?.full, false)
  assert.equal(await tap(first, 'perm:allow:abcde', prompt.id), PERMISSION_MORE_REFUSAL)

  const h = await restart(s, first)
  await connect(h)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), PERMISSION_MORE_REFUSAL)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'live', 'a refused tap takes nothing')
  await tap(h, 'perm:more:abcde', prompt.id)
  const view = h.chat.permEdits.filter(e => e.messageId === prompt.id).at(-1)
  assert.equal(view?.perm?.full, true, JSON.stringify(view))
  // A third router: what was shown is in the row.
  const again = await restart(s, h)
  await connect(again)
  assert.equal(await tap(again, 'perm:allow:abcde', prompt.id), 'Sent: allow')
  assert.equal(again.agent.permissions.length, 1)
})

test('a redacted request can never be allowed after a restart, also when only the store hid something; Deny works', async () => {
  // The router knows the secret.
  const s = newStore()
  const { h: first, prompt } = await prompted(s, {}, { input_preview: '{"command":"curl -H SECRET-TOKEN"}' })
  assert.equal(prompt.opts?.perm?.redacted, true)
  const h = await restart(s, first)
  ;(h.router as unknown as { secrets: string[] }).secrets = []
  await connect(h)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), PERMISSION_REDACTED_REFUSAL, 'the stored details look clean to a router that lost the secret')
  assert.deepEqual(h.agent.permissions, [])

  // Only the store hides it: the row no longer holds what was asked, so it can only be denied.
  const s2 = newStore(t => t.replaceAll('masked-by-store', '[redacted]'))
  const { h: first2, prompt: prompt2 } = await prompted(s2, {}, { input_preview: '{"command":"echo masked-by-store"}' })
  assert.equal(await tap(first2, 'perm:allow:abcde', prompt2.id), PERMISSION_REDACTED_REFUSAL)
  const h2 = await restart(s2, first2)
  await connect(h2)
  assert.equal(await tap(h2, 'perm:allow:abcde', prompt2.id), PERMISSION_REDACTED_REFUSAL)
  await tap(h2, 'perm:more:abcde', prompt2.id)
  assert.equal(await tap(h2, 'perm:allow:abcde', prompt2.id), PERMISSION_REDACTED_REFUSAL)
  assert.deepEqual(h2.agent.permissions, [])
  assert.equal(await tap(h2, 'perm:deny:abcde', prompt2.id), 'Sent: deny')
})

test('the expiry counts from the request, not from the restart: 20 minutes before and 11 after is expired', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first, 20 * MINUTE)
  await connect(h)
  ;(h.clock as unknown as { t: number }).t += 11 * MINUTE
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'Expired.')
  assert.deepEqual(h.agent.permissions, [])
  assert.match(lastEdit(h, prompt.id) ?? '', /Expired/)
  assert.notEqual(permRows(s)[0]?.state, 'live')
})

test('expired during the restart: no verdict, and the prompt loses its buttons at the start without a tap', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first, PERMISSION_TTL_MS + MINUTE)
  await connect(h)
  await pass(h, 2 * SWEEP_MS)
  assert.match(lastEdit(h, prompt.id) ?? '', /Expired/)
  assert.equal(keyboardGone(h, prompt.id), true)
  assert.notEqual(permRows(s)[0]?.state, 'live')
  assert.equal(h.router.pending.size, 0)
  assert.notEqual(await tap(h, 'perm:allow:abcde', prompt.id), 'Sent: allow')
  assert.deepEqual(h.agent.permissions, [])
})

test('a locked router takes no tap; a stranger is refused; neither uses up the prompt', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await connect(h)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id, '999'), 'Not allowed')
  setLocked(h.router, true)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'locked')
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'live')
  setLocked(h.router, false)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'Sent: allow')
  assert.equal(h.agent.permissions.length, 1)
})

test('two taps at once, Allow and Deny: one verdict', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await connect(h)
  await Promise.all([
    h.chat.callback({ pressId: 'two-a', data: 'perm:deny:abcde', message: prompt.id, from: h.router.ownerId }),
    h.chat.callback({ pressId: 'two-b', data: 'perm:allow:abcde', message: prompt.id, from: h.router.ownerId }),
  ])
  await flush()
  assert.deepEqual(h.agent.permissions.map(p => p.behavior), ['deny'])
  assert.deepEqual(h.chat.answers.slice(-2).map(a => a.text), ['Sent: deny', OVER])
})

// ---------- a tap that a kill cut off ----------

// The router dies between the claim of the tap and the verdict: the row is claimed, nothing was sent.
function cutOff(s: MessagesStore, h: H, behavior: 'allow' | 'deny'): void {
  const row = permRows(s)[0]
  assert.ok(row)
  assert.equal(s.claim(row.id, `perm:${behavior}:abcde`, 'cut-press', h.clock.now()), true)
}

test('a claimed tap that a kill cut off: the same verdict goes once to the same process when it is back, and to nobody before', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  cutOff(s, first, 'allow')
  const h = await restart(s, first)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(h.agent.permissions, [], 'nothing before the session is back')
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), HANDLED, 'another verdict is not taken')
  await connect(h, 5151, PROJ)
  assert.deepEqual(h.agent.permissions, [], 'a folder mate is not the process')
  await connect(h)
  assert.deepEqual(h.agent.permissions.map(p => [p.requestId, p.behavior]), [['abcde', 'allow']])
  assert.match(lastEdit(h, prompt.id) ?? '', /Sent: allow$/)
  assert.equal(permRows(s)[0]?.state, 'done')
  // The session registers once more (its channel reconnected): no second verdict.
  await connect(h)
  await pass(h, 2 * SWEEP_MS)
  assert.equal(h.agent.permissions.length, 1)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), OVER)
})

test('a cut-off tap is not repeated after the expiry, nor to another process', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  cutOff(s, first, 'allow')
  const h = await restart(s, first, PERMISSION_TTL_MS + MINUTE)
  await connect(h)
  await pass(h, 2 * SWEEP_MS)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(keyboardGone(h, prompt.id), true)
  assert.notEqual(permRows(s)[0]?.state, 'claimed')

  const s2 = newStore()
  const { h: first2 } = await prompted(s2)
  cutOff(s2, first2, 'allow')
  const h2 = await restart(s2, first2)
  h2.platform.starts.set(PID, 'another-start')
  await connect(h2)
  await pass(h2, 2 * SWEEP_MS)
  assert.deepEqual(h2.agent.permissions, [])
  assert.notEqual(permRows(s2)[0]?.state, 'claimed')
})

test('a cut-off tap and a lock: while the router is locked no verdict leaves a row, and none follows after the unlock', async () => {
  for (const behavior of ['allow', 'deny'] as const) {
    const s = newStore()
    const { h: first, prompt } = await prompted(s)
    cutOff(s, first, behavior)
    const h = await restart(s, first)
    setLocked(h.router, true)
    await connect(h)
    await pass(h, 2 * SWEEP_MS)
    assert.deepEqual(h.agent.permissions, [], `${behavior}: nothing while locked`)
    assert.notEqual(permRows(s)[0]?.state, 'claimed', 'the row is over: the request is the desk\'s')
    assert.equal(keyboardGone(h, prompt.id), true)
    setLocked(h.router, false)
    await connect(h)
    await pass(h, 2 * SWEEP_MS)
    assert.equal(await tap(h, `perm:${behavior}:abcde`, prompt.id), OVER)
    assert.deepEqual(h.agent.permissions, [], `${behavior}: nothing after the unlock`)
  }
})

// ---------- the request that was shown ----------

const unplace = (s: MessagesStore): void => {
  (s as unknown as { db: { prepare(q: string): { run(): unknown } } }).db.prepare("UPDATE buttons SET message_id = NULL WHERE kind = 'perm'").run()
}

test('a row without its message was not shown yet: a tap and a typed verdict are refused and the button stays live', async () => {
  {
    const s = newStore()
    const { h, prompt } = await prompted(s)
    unplace(s)
    assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), NOT_SHOWN_TEXT)
    assert.equal(await tap(h, 'perm:deny:abcde', null), NOT_SHOWN_TEXT)
    await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(60) }))
    await flush()
    assert.ok(h.chat.texts().some(t => t.includes(NOT_SHOWN_TEXT)), JSON.stringify(h.chat.texts()))
    assert.deepEqual(h.agent.permissions, [])
    assert.deepEqual(h.agent.sent, [])
    assert.equal(permRows(s)[0]?.state, 'live')
  }
  // After a restart such a row is over: its prompt may never have reached the chat.
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  unplace(s)
  const h = await restart(s, first)
  await connect(h)
  assert.notEqual(permRows(s)[0]?.state, 'live')
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER)
  assert.deepEqual(h.agent.permissions, [])
})

test('a tap counts only on the message the request was shown in: another message, or no message id, is not a verdict', async () => {
  for (const restarted of [false, true]) {
    const s = newStore()
    const { h: first, prompt } = await prompted(s)
    const h = restarted ? await restart(s, first) : first
    if (restarted) await connect(h)
    assert.equal(await tap(h, 'perm:allow:abcde', tgMsg(987)), OVER)
    assert.equal(await tap(h, 'perm:deny:abcde', null), OVER)
    assert.deepEqual(h.agent.permissions, [])
    assert.equal(permRows(s)[0]?.state, 'live', 'and the prompt is not used up')
    assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'Sent: allow')
    assert.equal(h.agent.permissions.length, 1)
  }
})

test('a prompt the tool run answered at the desk (PostToolUse) is over in its row too: no marker, and a typed verdict sends nothing', async () => {
  const dir = markerDir()
  const s = newStore()
  const { h: first } = await prompted(s)
  const h = await restart(s, first)
  await connect(h)
  assert.equal(existsSync(markerPath(PID, dir)), true)
  const k = callKey({ command: 'ls' })
  h.agent.receive(new FakeConn(), { t: 'hook', event: 'PostToolUse', claudePid: PID, cwd: PROJ, payload: { tool_name: 'Bash', input_hash: k.hash, input_head: k.head } })
  await flush()
  assert.notEqual(permRows(s)[0]?.state, 'live')
  assert.equal(existsSync(markerPath(PID, dir)), false)
  await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(70) }))
  await flush()
  await connect(h)
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(h.router.pending.size, 0)
})

test('settling the last run leaves the prompts and questions of this run alone', async () => {
  const s = newStore()
  const { h, prompt } = await prompted(s)
  h.agent.receive(new FakeConn(), { t: 'ask', claudePid: PID, cwd: PROJ, ...QUESTION })
  await flush()
  assert.equal(await settleOrphans(h.router), 0)
  assert.equal(h.router.asks.size, 1)
  assert.deepEqual(askRows(s).map(b => b.state), ['live'])
  assert.equal(h.chat.rowEdits.length, 0)
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), 'Sent: allow')
})

// ---------- other ways a prompt ends ----------

test('an answer at the terminal after the restart ends the row: the prompt says so and a tap is too late', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await connect(h)
  const k = callKey({ command: 'ls' })
  h.agent.receive(new FakeConn(), { t: 'hook', event: 'PermResolved', claudePid: PID, cwd: PROJ, payload: { tool_name: 'Bash', input_hash: k.hash, input_head: k.head, verdict: 'allowed' } })
  await flush()
  assert.match(lastEdit(h, prompt.id) ?? '', /Allowed in terminal/)
  assert.notEqual(permRows(s)[0]?.state, 'live')
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), OVER)
  assert.deepEqual(h.agent.permissions, [])
})

test('a typed verdict (yes / no with the request id) takes the same path: not back yet, then one verdict, then no second one', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(30) }))
  await flush()
  assert.deepEqual(h.agent.permissions, [])
  assert.ok(h.chat.texts().some(t => t.includes(NOT_BACK_TEXT)), JSON.stringify(h.chat.texts()))
  assert.deepEqual(h.agent.sent, [], 'the text is not sent to a session')
  await connect(h)
  await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(31) }))
  await flush()
  assert.deepEqual(h.agent.permissions.map(p => p.behavior), ['allow'])
  assert.match(lastEdit(h, prompt.id) ?? '', /Sent: allow$/)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), OVER)
  assert.equal(h.agent.permissions.length, 1)
})

test('a text verdict that a restart replays is never a verdict', async () => {
  const s = newStore()
  const { h: first } = await prompted(s)
  // The router dies while it holds the text: its row is open at the next start.
  const item = textFrom('yes abcde', { messageId: tgMsg(40) })
  s.intake({ kind: 'message', intakeKey: 'fake:left-over', inbound: item, albumKey: null }, first.clock.now())
  const h = await restart(s, first)
  await connect(h)
  await pass(h, 3 * SWEEP_MS)
  assert.deepEqual(h.agent.permissions, [])
  assert.deepEqual(h.agent.sent, [], 'and it is not handed to a session as a message')
  assert.ok(h.chat.texts().some(t => /A restart came between/.test(t)), JSON.stringify(h.chat.texts()))
  assert.equal(permRows(s)[0]?.state, 'live')
})

test('a text verdict that came in during a lock is never a verdict, also for a prompt of the last run', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  await connect(h)
  await h.chat.inbound({ ...textFrom('yes abcde', { messageId: tgMsg(50) }), lockedIn: true })
  await flush()
  assert.deepEqual(h.agent.permissions, [])
  assert.equal(permRows(s)[0]?.state, 'live')
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), 'Sent: deny')
})

// ---------- start and stop ----------

test('a clean stop leaves a prompt that has a row, and the marker of its session; the next start keeps the marker until the prompt ends', async () => {
  const dir = markerDir()
  const open = fileStore()
  const { h: first, prompt } = await prompted(open())
  assert.equal(existsSync(markerPath(PID, dir)), true)
  await first.router.stop()
  assert.equal(first.chat.edits.some(e => e.messageId === prompt.id), false, 'the prompt is not edited')
  assert.equal(existsSync(markerPath(PID, dir)), true, 'the marker stays: the prompt is still open')

  const h = await restart(open(), first)
  assert.equal(existsSync(markerPath(PID, dir)), true)
  await connect(h)
  assert.equal(existsSync(markerPath(PID, dir)), true)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), 'Sent: deny')
  assert.equal(existsSync(markerPath(PID, dir)), false)
})

test('a start removes the marker of a session whose prompt is over, as before', async () => {
  const dir = markerDir()
  const s = newStore()
  const { h: first } = await prompted(s)
  const h = await restart(s, first, PERMISSION_TTL_MS + MINUTE)
  await flush()
  assert.equal(existsSync(markerPath(PID, dir)), false)
  void h
})

const PLAN = { tool_name: 'ExitPlanMode', tool_input: { plan: 'Step one. Step two.' } }

for (const [name, msg] of [['a question', QUESTION], ['a plan approval', PLAN]] as const) {
  test(`${name} before a restart: at the start its message says it went back to the desk, without buttons; a tap does nothing`, async () => {
    const s = newStore()
    const first = await run(s)
    await connect(first)
    first.agent.receive(new FakeConn(), { t: 'ask', claudePid: PID, cwd: PROJ, ...msg })
    await flush()
    assert.equal(first.router.asks.size, 1)
    const asked = [...first.router.asks.values()][0]
    const id = asked?.messageIds.at(-1)
    assert.ok(id !== undefined)
    assert.deepEqual(askRows(s).map(b => b.state), ['live'])

    const h = await restart(s, first)
    await pass(h, 1000)
    const edit = h.chat.rowEdits.filter(e => e.messageId === id).at(-1)
    assert.ok(edit, JSON.stringify(h.chat.edits))
    assert.ok(edit.text.endsWith(QUESTION_AT_DESK_TEXT), edit.text)
    assert.deepEqual(edit.rows, [])
    assert.deepEqual(askRows(s).map(b => b.state), ['void'])
    const data = (first.chat.sent.find(m => m.id === id)?.opts?.rows ?? []).flat()[0]?.data ?? ''
    assert.ok(data !== '')
    await tap(h, data, id)
    assert.equal(h.router.asks.size, 0)
    // Once is enough: the next start says nothing more.
    const third = await restart(s, h)
    await pass(third, 1000)
    assert.equal(third.chat.rowEdits.length, 0)
  })
}

test('a question that was answered before the kill is not edited at the next start', async () => {
  const s = newStore()
  const first = await run(s)
  await connect(first)
  first.agent.receive(new FakeConn(), { t: 'ask', claudePid: PID, cwd: PROJ, ...QUESTION })
  await flush()
  const asked = [...first.router.asks.values()][0]
  const id = asked?.messageIds.at(-1)
  const data = (first.chat.sent.find(m => m.id === id)?.opts?.rows ?? []).flat()[0]?.data ?? ''
  await tap(first, data, id)
  assert.equal(first.router.asks.size, 0)
  assert.deepEqual(askRows(s).map(b => b.state), ['void'])
  const h = await restart(s, first)
  await pass(h, 1000)
  assert.equal(h.chat.rowEdits.filter(e => e.messageId === id).length, 0)
})

test('the keyboard of a prompt with a live row is not stripped at the start', async () => {
  const s = newStore()
  const { h: first, prompt } = await prompted(s)
  const h = await restart(s, first)
  h.store.liveButtons = JSON.stringify([{ messageId: prompt.id, dm: true }, { messageId: tgMsg(999), dm: true }])
  stripStaleKeyboards(h.router)
  await pass(h, 2000)
  assert.equal(h.chat.clearedKeyboards.some(c => String(c.messageId) === String(prompt.id)), false, JSON.stringify(h.chat.clearedKeyboards))
  assert.equal(h.chat.clearedKeyboards.some(c => String(c.messageId) === String(tgMsg(999))), true)
})

// ---------- buttons in memory: as today ----------

for (const buttons of ['memory', null] as const) {
  test(`buttons ${buttons ?? 'absent'}: no row is written, a clean stop edits the prompt, a start clears the marker, and a tap after a restart is too late`, async () => {
    const dir = markerDir()
    const open = fileStore()
    const s = open()
    const { h: first, prompt } = await prompted(s, { buttons })
    first.agent.receive(new FakeConn(), { t: 'ask', claudePid: PID, cwd: PROJ, ...QUESTION })
    await flush()
    assert.deepEqual(permRows(s), [])
    assert.deepEqual(askRows(s), [])
    assert.equal(existsSync(markerPath(PID, dir)), true)
    await first.router.stop()
    assert.equal(lastEdit(first, prompt.id)?.endsWith(BRIDGE_RESTART_TEXT), true)
    assert.equal(existsSync(markerPath(PID, dir)), false)

    const h = await restart(open(), first, 5_000, { buttons })
    await connect(h)
    assert.equal(h.router.pending.size, 0)
    assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), OVER)
    assert.deepEqual(h.agent.permissions, [])
    assert.equal(h.chat.rowEdits.length, 0, 'no question is edited at the start')

    // In one run the verdict works as it always did.
    const fresh = await ask(h, await connect(h), 'bcdef')
    assert.equal(await tap(h, 'perm:allow:bcdef', fresh.id), 'Sent: allow')
    assert.equal(await tap(h, 'perm:allow:bcdef', fresh.id), OVER)
    assert.deepEqual(h.agent.permissions.map(p => p.requestId), ['bcdef'])
  })
}

// ---------- findings of the final review ----------

const deskHook = (event: 'PermResolved' | 'PostToolUse', verdict?: 'allowed' | 'denied') => {
  const k = callKey({ command: 'ls' })
  return { t: 'hook', event, claudePid: PID, cwd: PROJ, payload: { tool_name: 'Bash', input_hash: k.hash, input_head: k.head, ...(verdict ? { verdict } : {}) } }
}

for (const [name, hook] of [['denied at the desk', deskHook('PermResolved', 'denied')], ['run at the desk (PostToolUse)', deskHook('PostToolUse')]] as const) {
  test(`a cut-off Allow is not repeated once the request was ${name}: any answer at the desk wins`, async () => {
    const s = newStore()
    const { h: first, prompt } = await prompted(s)
    cutOff(s, first, 'allow')
    const h = await restart(s, first)
    h.agent.receive(new FakeConn(), hook)
    await flush()
    assert.notEqual(permRows(s)[0]?.state, 'claimed', 'the claimed row is over')
    assert.equal(keyboardGone(h, prompt.id), true)
    await connect(h)
    await pass(h, 2 * SWEEP_MS)
    assert.deepEqual(h.agent.permissions, [])
  })
}

test('a kill between the send of a prompt and the record of its message: the owner is told once to answer at the desk, and a typed verdict for that request is never a message for a session', async () => {
  const s = newStore()
  const { h: first } = await prompted(s)
  unplace(s)
  const h = await restart(s, first)
  await connect(h)
  await pass(h, 2000)
  const told = h.chat.texts().filter(t => /at the desk/.test(t) && /Bash/.test(t))
  assert.equal(told.length, 1, JSON.stringify(h.chat.texts()))
  await h.chat.inbound(textFrom('no abcde', { messageId: tgMsg(80) }))
  await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(81) }))
  await flush()
  assert.deepEqual(h.agent.sent, [], 'not handed to a session')
  assert.deepEqual(h.agent.permissions, [])
  // The next start says nothing more.
  const third = await restart(s, h)
  await connect(third)
  await pass(third, 2000)
  assert.equal(third.chat.texts().filter(t => /at the desk/.test(t)).length, 0)
  await third.chat.inbound(textFrom('no abcde', { messageId: tgMsg(82) }))
  await flush()
  assert.deepEqual(third.agent.sent, [])
})

test('a typed verdict for a request that was answered is not a message for a session either; an unknown id is a message as before', async () => {
  const s = newStore()
  const { h, prompt } = await prompted(s)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), 'Sent: deny')
  await h.chat.inbound(textFrom('yes abcde', { messageId: tgMsg(83) }))
  await flush()
  assert.deepEqual(h.agent.sent, [])
  assert.equal(h.agent.permissions.length, 1)
  await h.chat.inbound(textFrom('yes zzzzz', { messageId: tgMsg(84) }))
  await pass(h, 1000)
  assert.deepEqual(h.agent.sent.map(x => x.content), ['yes zzzzz'])
})

test('the store fails in the middle of keeping a prompt: no live row is left, Allow is refused and Deny still works', async () => {
  const s = newStore()
  const h = await run(s)
  const conn = await connect(h)
  const by = s.buttonBy.bind(s)
  s.buttonBy = (kind, ref) => {
    if (kind === 'perm') throw new Error('disk I/O error')
    return by(kind, ref)
  }
  const prompt = await ask(h, conn)
  s.buttonBy = by
  assert.equal(permRows(s).filter(b => b.state === 'live').length, 0, JSON.stringify(permRows(s).map(b => b.state)))
  assert.equal(prompt.opts?.perm?.redacted, true, 'no Allow on the keyboard')
  assert.equal(await tap(h, 'perm:allow:abcde', prompt.id), PERMISSION_REDACTED_REFUSAL)
  assert.equal(await tap(h, 'perm:deny:abcde', prompt.id), 'Sent: deny')
  assert.deepEqual(h.agent.permissions.map(p => p.behavior), ['deny'])
})
