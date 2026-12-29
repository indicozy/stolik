// The short quote of the session's own message (deliver.ts withReplyQuote). With outbox "memory" it is what it always
// was: only the session's own labels are dropped, by exact match. With the outbox on, the label of a sent message also
// carries a visible id and notes; the quote is then taken from the body the store kept for that message, not guessed.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { next } from '../src/brain/inbox.ts'
import { chatId } from '../src/brain/sessions.ts'
import { withReplyQuote } from '../src/router/deliver.ts'
import { makeIntake } from '../src/router/intake.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { FakeConn, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const PROJ = `${HOME}/proj`
const SID = '11111111-2222-3333-4444-555555555555'
const quoteOf = (text: string, own: { name: string; backendSessionId: string | null }): string =>
  withReplyQuote(textFrom('ok', { replyToId: tgMsg(5), replyToText: text }), 'ok', [], own).split('\n')[0]

test('a message sent under an older chat id keeps its label in the quote, as before the outbox', () => {
  // `[proj-abc] ` is no label of this session now: it is quoted whole.
  assert.equal(quoteOf('[proj-abc] hello', { name: 'proj', backendSessionId: SID }), '[reply to #5 (your message): "[proj-abc] hello"]')
  assert.equal(quoteOf('[proj-abc] hello', { name: 'proj', backendSessionId: null }), '[reply to #5 (your message): "[proj-abc] hello"]')
})

test('a body that starts with the words of a note keeps them', () => {
  const own = { name: 'proj', backendSessionId: SID }
  for (const body of ['(possible repeat) is what the log said', '(delayed 5 min) is what the board showed']) {
    assert.equal(quoteOf(`[proj-${chatId(SID)}] ${body}`, own), `[reply to #5 (your message): "${body}"]`)
    assert.equal(quoteOf(`[proj] ${body}`, own), `[reply to #5 (your message): "${body}"]`)
  }
})

test('with the body the store kept, the quote is that body without its label, whatever stands on the wire', () => {
  const own = { name: 'proj', backendSessionId: null }
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: '[proj-x7q] (delayed 3 min) (possible repeat) (possible repeat) said twice' })
  assert.equal(withReplyQuote(m, 'ok', [], own, '[proj] (possible repeat) said twice'), '[reply to #5 (your message): "(possible repeat) said twice"]\nok')
})

for (const mode of ['memory', 'shadow', 'durable'] as const) {
  test(`${mode}: a reply to an answer of the session reaches it with the answer's own words as the quote`, async () => {
    const store = openMessages(':memory:', { next })
    let h: ReturnType<typeof harness> | null = null
    const quiet = (): void => {}
    const intake = makeIntake(store, { now: () => h?.clock.now() ?? 0, log: quiet, notice: quiet, alert: quiet, fatal: quiet })
    h = harness({ intake, outbox: mode })
    await h.router.start()
    h.platform.dirs.add(PROJ)
    const conn = new FakeConn()
    h.agent.receive(conn, { t: 'register', claudePid: 4242, cwd: PROJ })
    await flush()
    h.agent.receive(conn, { t: 'reply', reqId: 'r1', text: '(possible repeat) is what the log said', kind: 'response' })
    await flush()
    const answer = h.chat.sent.at(-1)
    assert.match(answer?.text ?? '', mode === 'memory' ? /^\[proj\] \(possible repeat\) is/ : /^\[proj-...\] \(possible repeat\) is/)
    await h.chat.inbound(textFrom('and then?', { replyToId: answer?.id, replyToText: answer?.text }))
    await flush()
    const got = h.agent.sent.at(-1)
    assert.equal(got?.content, `[reply to #${String(answer?.id).replace('tg:', '')} (your message): "(possible repeat) is what the log said"]\nand then?`)
  })
}
