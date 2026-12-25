// Idle close of an opencode session through the router: its backend's turn feed (activity()) decides. Idle and old is warned
// at 55 minutes and closed at 60; busy or unknown is never warned. A Claude session still uses its transcript.
import './helpers/isolate.ts'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFolder } from '../src/adapters/transcripts.ts'
import { MINUTE } from '../src/brain/common.ts'
import { FakeAgent, FakeConn, flush, harness } from './helpers/fakes.ts'

const HOME_DIR = mkdtempSync(join(tmpdir(), 'opencode-idle-'))
after(() => rmSync(HOME_DIR, { recursive: true, force: true }))

const OC_PROJ = '/work/oc-proj'
const CL_PROJ = '/work/cl-proj'
const OC_PID = 6161
const CL_PID = 4242
const CL_SID = 'idle-claude-1'

// A backend whose turn state the test sets. `busy: null` means the feed does not know (no answer).
class FeedAgent extends FakeAgent {
  busy: boolean | null = false
  lastActiveAt = 0
  readonly asked: string[] = []
  activity(key: unknown): { busy: boolean; lastActiveAt: number } | null {
    this.asked.push(String(key))
    return this.busy === null ? null : { busy: this.busy, lastActiveAt: this.lastActiveAt }
  }
}

// The fake process exits on SIGTERM (the registry sweep then drops the session, as it does for a real exit).
function exitOnTerm(h: { platform: { signal: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => boolean; dead: Set<number> } }): void {
  const signal = h.platform.signal.bind(h.platform)
  h.platform.signal = (pid, sig) => {
    const ok = signal(pid, sig)
    if (sig === 'SIGTERM' && (pid === OC_PID || pid === CL_PID)) h.platform.dead.add(pid)
    return ok
  }
}

const sentWith = (h: { chat: { sent: Array<{ text: string; opts?: any }> } }, prefix: string) =>
  h.chat.sent.filter((m) => m.text.startsWith(prefix))
const warnings = (h: Parameters<typeof sentWith>[0]) => sentWith(h, '💤 Closing this session')
const closeNotices = (h: Parameters<typeof sentWith>[0]) => h.chat.sent.filter((m) => m.text.includes('] Closed '))
const signalsTo = (h: { platform: { signals: Array<{ pid: number; sig: string }> } }, pid: number) =>
  h.platform.signals.filter((x) => x.pid === pid)

// An opencode session registered with the feed backend, in a DM-mode router with the default 60 minute idle limit.
async function opencodeSession(busy: boolean | null) {
  const oc = new FeedAgent()
  oc.busy = busy
  const h = harness({ home: HOME_DIR, opencodeAgent: oc })
  await h.router.start()
  exitOnTerm(h)
  h.platform.dirs.add(OC_PROJ)
  oc.lastActiveAt = h.clock.now()
  oc.receive(new FakeConn(), { t: 'register', claudePid: null, agent: 'opencode', agentPid: OC_PID, cwd: OC_PROJ })
  await flush()
  const s = h.router.registry.list().find((x) => x.agent === 'opencode')
  assert.ok(s, 'the opencode session is registered')
  return { ...h, oc, s }
}

// Steps the clock in steps of at most five minutes, letting each sweep and message run, so a busy session is seen at every check.
async function run(h: { clock: { advance: (ms: number) => void } }, minutes: number): Promise<void> {
  for (let left = minutes; left > 0; left -= 5) {
    h.clock.advance(Math.min(5, left) * MINUTE)
    await flush()
  }
}

test('an opencode session idle for the limit is warned at 55 minutes and closed at 60', async () => {
  const h = await opencodeSession(false)
  await run(h, 54)
  assert.equal(warnings(h).length, 0, 'no warning before 55 minutes')
  await run(h, 1)
  assert.equal(warnings(h).length, 1)
  await run(h, 4)
  assert.equal(signalsTo(h, OC_PID).length, 0, 'not closed at 59 minutes')
  await run(h, 1)
  assert.deepEqual(signalsTo(h, OC_PID).map((x) => x.sig), ['SIGTERM'])
  assert.equal(closeNotices(h).length, 1)
  assert.match(closeNotices(h)[0].text, /^\[.+\] Closed after 60 min idle\./)
  assert.ok(h.oc.asked.includes(h.s.key), 'the close decision read the backend feed')
})

test('an opencode session that is busy in its turn is never warned or closed', async () => {
  const h = await opencodeSession(true)
  await run(h, 120)
  assert.equal(warnings(h).length, 0)
  assert.equal(signalsTo(h, OC_PID).length, 0)
  assert.equal(closeNotices(h).length, 0)
})

test('an opencode session whose feed does not know its state is never warned or closed', async () => {
  const h = await opencodeSession(null)
  await run(h, 120)
  assert.equal(warnings(h).length, 0)
  assert.equal(signalsTo(h, OC_PID).length, 0)
  assert.equal(closeNotices(h).length, 0)
})

test('a Claude session still uses its transcript and is closed at 60 minutes, not through the feed', async () => {
  const oc = new FeedAgent()
  oc.busy = false
  const h = harness({ home: HOME_DIR, opencodeAgent: oc })
  await h.router.start()
  exitOnTerm(h)
  h.platform.dirs.add(CL_PROJ)
  h.agent.receive(new FakeConn(), { t: 'register', claudePid: CL_PID, cwd: CL_PROJ })
  await flush()
  const s = h.router.registry.list().find((x) => x.agent !== 'opencode')
  assert.ok(s, 'the claude session is registered')
  s.backendSessionId = CL_SID
  const dir = join(HOME_DIR, '.claude', 'projects', projectFolder(CL_PROJ))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${CL_SID}.jsonl`)
  writeFileSync(file, '{"type":"user","message":{"content":"hi"}}\n')
  const t = (h.clock.now() - 2 * 60 * MINUTE) / 1000
  utimesSync(file, t, t)

  await run(h, 55)
  assert.equal(warnings(h).length, 1, 'warned at 55 minutes by the transcript path')
  await run(h, 5)
  assert.deepEqual(signalsTo(h, CL_PID).map((x) => x.sig), ['SIGTERM'])
  assert.equal(closeNotices(h).length, 1)
  assert.ok(!oc.asked.includes(s.key), 'the feed is not asked about a Claude session')
})
