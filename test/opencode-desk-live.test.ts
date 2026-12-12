// Opt-in live check of the opencode desk against the real shared service (T8). It runs only with STOLIK_OC_LIVE=1,
// because it needs `opencode serve --service` running and a local model up. It creates a session in a fresh temp dir,
// sets the model, prompts once, waits for the turn to end, then deletes the session and the dir. The service password
// is read from service.json and is never printed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { resolveService, type OcEndpoint } from '../src/adapters/agent/opencode-service-client.ts'
import { ocFetch, basicAuth } from '../src/adapters/agent/opencode-http.ts'
import { EVENT_TYPES, parseSse, TurnTracker, type TurnFact } from '../src/adapters/agent/opencode-events.ts'

const LIVE = process.env.STOLIK_OC_LIVE === '1'
const MODEL = { providerID: 'basalt-qwen4', id: 'Qwen4 35B A3B' }
const PROMPT = 'Reply with the single word: ok'
const TURN_MS = 90_000

function run(argv: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { timeout: 15_000 }, (err, stdout) => {
      resolve({ code: err ? 1 : 0, stdout: String(stdout) })
    })
  })
}

// Opens the event stream and resolves with the first turn-end fact for the session, or rejects on timeout.
async function waitForTurnEnd(ep: OcEndpoint, sessionId: string, open: () => Promise<void>): Promise<TurnFact> {
  const url = `http://127.0.0.1:${ep.port}/api/event?${EVENT_TYPES.map((t) => `types=${t}`).join('&')}`
  const res = await fetch(url, {
    headers: { authorization: basicAuth(ep.password), accept: 'text/event-stream' },
    signal: AbortSignal.timeout(TURN_MS),
  })
  if (!res.ok || !res.body) throw new Error(`event stream: HTTP ${res.status}`)
  await open()
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const tracker = new TurnTracker()
  let carry = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) throw new Error('event stream closed before the turn ended')
      const parsed = parseSse(decoder.decode(value, { stream: true }), carry)
      carry = parsed.carry
      for (const e of parsed.events) {
        for (const fact of tracker.feed(e)) {
          if (fact.sessionId !== sessionId) continue
          if (fact.kind === 'ended') return fact
          if (fact.kind === 'failed' || fact.kind === 'gone') throw new Error(`turn ${fact.kind}: ${fact.kind === 'failed' ? fact.message : ''}`)
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

test('opencode desk live: a fresh session takes one prompt and its turn ends', { skip: !LIVE, timeout: TURN_MS + 60_000 }, async () => {
  const ep = await resolveService(run, (p) => readFile(p, 'utf8'), homedir())
  assert.ok(ep, 'opencode service is not running (no port or password)')

  const dir = await mkdtemp(join(tmpdir(), 'stolik-oc-live-'))
  let sessionId: string | null = null
  try {
    const created = await ocFetch(ep, 'POST', '/api/session', { title: 'stolik live check', location: { directory: dir } })
    const id: unknown = created.body?.data?.id
    assert.ok(created.status >= 200 && created.status < 300 && typeof id === 'string', `session create: HTTP ${created.status}`)
    sessionId = id

    const model = await ocFetch(ep, 'POST', `/api/session/${encodeURIComponent(sessionId)}/model`, MODEL)
    assert.ok(model.status >= 200 && model.status < 300, `set model: HTTP ${model.status}`)

    const fact = await waitForTurnEnd(ep, sessionId, async () => {
      const sent = await ocFetch(ep, 'POST', `/api/session/${encodeURIComponent(sessionId!)}/prompt`, { text: PROMPT, delivery: 'queue' })
      assert.ok(sent.status >= 200 && sent.status < 300, `prompt: HTTP ${sent.status}`)
    })
    assert.equal(fact.kind, 'ended')
  } finally {
    if (sessionId) await ocFetch(ep, 'DELETE', `/api/session/${encodeURIComponent(sessionId)}`).catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
