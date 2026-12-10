// The pure parts of the pi host (pi-core.ts): spec parsing, the API key, the inbound header (equal to opencode's), the
// stolik tool handlers with an injected send, and the busy differ. No pi-durable here.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parsePiSpec,
  resolveApiKey,
  inboundText,
  replyTool,
  closeSessionTool,
  readMessage,
  turnMessage,
  PI_HEADER,
  type Send,
} from '../src/adapters/agent/pi-core.ts'
import { OC_HEADER } from '../src/adapters/agent/opencode.ts'

const good = {
  cwd: '/work/proj',
  stateFile: '/state/pi/proj-abcd1234.sqlite',
  model: 'Qwen4 35B A3B',
  readOnly: false,
  pi: { baseUrl: 'http://127.0.0.1:8081/v1', contextWindow: 262144, maxTokens: 8192, apiKeyEnv: null },
  instructions: 'be brief',
}
const raw = (over: Record<string, unknown> = {}) => JSON.stringify({ ...good, ...over })

test('parsePiSpec accepts a complete spec and fills apiKeyEnv with null', () => {
  const s = parsePiSpec(raw())
  assert.deepEqual(s, { ...good, resume: false })
  const s2 = parsePiSpec(JSON.stringify({ ...good, pi: { ...good.pi, apiKeyEnv: undefined } }))
  assert.equal(s2.pi.apiKeyEnv, null)
})

test('parsePiSpec rejects unset, non-JSON and non-object input', () => {
  assert.throws(() => parsePiSpec(undefined), /STOLIK_PI_SPEC is not set/)
  assert.throws(() => parsePiSpec(''), /STOLIK_PI_SPEC is not set/)
  assert.throws(() => parsePiSpec('{bad json'), /STOLIK_PI_SPEC is not JSON/)
  assert.throws(() => parsePiSpec('null'), /STOLIK_PI_SPEC\.\(root\) is missing/)
  assert.throws(() => parsePiSpec('42'), /STOLIK_PI_SPEC\.\(root\)/)
})

test('parsePiSpec names each missing or invalid field', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ cwd: 'relative/path' }, 'cwd'],
    [{ cwd: undefined }, 'cwd'],
    [{ stateFile: '' }, 'stateFile'],
    [{ model: undefined }, 'model'],
    [{ readOnly: 'yes' }, 'readOnly'],
    [{ instructions: undefined }, 'instructions'],
    [{ pi: undefined }, 'pi'],
    [{ pi: { ...good.pi, baseUrl: 'ftp://x' } }, 'pi.baseUrl'],
    [{ pi: { ...good.pi, contextWindow: 0 } }, 'pi.contextWindow'],
    [{ pi: { ...good.pi, maxTokens: 1.5 } }, 'pi.maxTokens'],
    [{ pi: { ...good.pi, apiKeyEnv: '' } }, 'pi.apiKeyEnv'],
  ]
  for (const [over, field] of cases) {
    assert.throws(
      () => parsePiSpec(JSON.stringify({ ...good, ...over })),
      (e: unknown) => e instanceof Error && e.message.includes(`STOLIK_PI_SPEC.${field} is missing or invalid`),
      `field ${field}`,
    )
  }
})

test('resolveApiKey: "local" without apiKeyEnv, the env value with it, "local" when the env var is empty', () => {
  const s = parsePiSpec(raw())
  assert.equal(resolveApiKey(s, { TOKEN: 'secret' }), 'local')
  const k = parsePiSpec(raw({ pi: { ...good.pi, apiKeyEnv: 'BASALT_KEY' } }))
  assert.equal(resolveApiKey(k, { BASALT_KEY: 'secret' }), 'secret')
  assert.equal(resolveApiKey(k, {}, () => {}), 'local')
  assert.equal(resolveApiKey(k, { BASALT_KEY: '' }, () => {}), 'local')
})

test('resolveApiKey: an empty or unset apiKeyEnv variable is reported once, naming the variable and never a key value', () => {
  const k = parsePiSpec(raw({ pi: { ...good.pi, apiKeyEnv: 'BASALT_KEY' } }))
  const lines: string[] = []
  assert.equal(resolveApiKey(k, { BASALT_KEY: '' }, (l) => lines.push(l)), 'local')
  assert.equal(resolveApiKey(k, {}, (l) => lines.push(l)), 'local')
  assert.equal(lines.length, 2, 'one line per start')
  for (const line of lines) assert.match(line, /BASALT_KEY/)
  assert.equal(resolveApiKey(k, { BASALT_KEY: 'sk-secret-value' }, (l) => lines.push(l)), 'sk-secret-value')
  assert.equal(lines.length, 2, 'a set variable reports nothing')
  assert.ok(lines.every((l) => !l.includes('sk-secret-value')))
})

test('the inbound header is the same text as opencode OC_HEADER', () => {
  assert.equal(PI_HEADER, OC_HEADER)
  assert.equal(inboundText('hi there'), OC_HEADER + 'hi there')
  assert.ok(inboundText('x').startsWith("[stolik] Message from the owner's chat. Answer with the stolik reply tool."))
})

// A send that records the message and answers with the given result.
function fakeSend(answer: (msg: any) => any): { send: Send; sent: any[] } {
  const sent: any[] = []
  const send: Send = async (msg) => {
    sent.push(msg)
    return answer(msg)
  }
  return { send, sent }
}

test('reply: sends the message with a reqId and reports sent, not sent (at the desk), and router errors', async () => {
  const ok = fakeSend((m) => ({ t: 'reply_result', reqId: m.reqId, ok: true, delivered: true }))
  const r = await replyTool({ text: 'done' }, ok.send)
  assert.deepEqual(r, { output: [{ type: 'text', text: 'sent' }] })
  assert.equal(ok.sent[0].t, 'reply')
  assert.equal(ok.sent[0].text, 'done')
  assert.equal(ok.sent[0].kind, 'response')
  assert.equal(ok.sent[0].level, 'default')
  assert.match(ok.sent[0].reqId, /^[0-9a-f]{16}$/)

  const desk = fakeSend((m) => ({ t: 'reply_result', reqId: m.reqId, ok: true, delivered: false }))
  const d = await replyTool({ text: 'fyi', kind: 'proactive', level: 'silent' }, desk.send)
  assert.equal(d.isError, undefined)
  assert.equal(d.output[0].text, 'not sent: user is at the desk (proactive messages are only delivered when away)')
  assert.equal(desk.sent[0].kind, 'proactive')
  assert.equal(desk.sent[0].level, 'silent')

  const bad = fakeSend((m) => ({ t: 'reply_result', reqId: m.reqId, ok: false, delivered: false, error: 'boom' }))
  const e = await replyTool({ text: 'x' }, bad.send)
  assert.equal(e.isError, true)
  assert.equal(e.output[0].text, 'error: boom')
})

test('reply: validates text, kind and level before sending', async () => {
  const s = fakeSend(() => {
    throw new Error('must not send')
  })
  for (const args of [{}, { text: '   ' }, { text: 5 }]) {
    const r = await replyTool(args as any, s.send)
    assert.equal(r.isError, true)
    assert.equal(r.output[0].text, 'reply failed: text is required')
  }
  const k = await replyTool({ text: 'x', kind: 'shout' }, s.send)
  assert.equal(k.output[0].text, 'reply failed: kind must be response, requested or proactive')
  const l = await replyTool({ text: 'x', level: 'loud' }, s.send)
  assert.equal(l.isError, true)
  assert.match(l.output[0].text, /^reply failed: level must be one of /)
  assert.equal(s.sent.length, 0)
})

test('reply: an unexpected router answer is an error', async () => {
  const s = fakeSend(() => ({ t: 'close_result', reqId: 'x', ok: true }))
  const r = await replyTool({ text: 'x' }, s.send)
  assert.deepEqual(r, { output: [{ type: 'text', text: 'reply failed: unexpected router answer' }], isError: true })
})

test('close_session: sends a close and reports the result', async () => {
  const ok = fakeSend((m) => ({ t: 'close_result', reqId: m.reqId, ok: true }))
  const r = await closeSessionTool(ok.send)
  assert.equal(ok.sent[0].t, 'close')
  assert.equal(r.isError, undefined)
  assert.match(r.output[0].text, /^Closing this session now\./)

  const bad = fakeSend((m) => ({ t: 'close_result', reqId: m.reqId, ok: false, error: 'no session' }))
  const e = await closeSessionTool(bad.send)
  assert.equal(e.isError, true)
  assert.equal(e.output[0].text, 'close_session failed: no session')

  const wrong = fakeSend((m) => ({ t: 'reply_result', reqId: m.reqId, ok: true, delivered: true }))
  const w = await closeSessionTool(wrong.send)
  assert.equal(w.output[0].text, 'close_session failed: unexpected router answer')
})

test('read_message: a missing ref is an error, with no log read', () => {
  const r = readMessage({})
  assert.equal(r.isError, true)
  assert.ok(r.output[0].text.length > 0)
})

test('turnMessage: null before the first look only when busy is known, then only on change', () => {
  // first look: idle is a change from null
  assert.deepEqual(turnMessage(null, undefined, 10), { t: 'turn', busy: false, at: 10 })
  assert.deepEqual(turnMessage(null, {}, 10), { t: 'turn', busy: false, at: 10 })
  assert.deepEqual(turnMessage(null, { run: {} }, 11), { t: 'turn', busy: true, at: 11 })
  // no change
  assert.equal(turnMessage(false, {}, 12), null)
  assert.equal(turnMessage(true, { run: {} }, 12), null)
  // changes
  assert.deepEqual(turnMessage(true, {}, 13), { t: 'turn', busy: false, at: 13 })
  assert.deepEqual(turnMessage(false, { run: {} }, 14), { t: 'turn', busy: true, at: 14 })
})
