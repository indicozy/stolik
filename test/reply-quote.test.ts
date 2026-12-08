// The reply quote in front of a message body (deliver.ts withReplyQuote): the one form every session gets.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { REPLY_QUOTE_MAX, withReplyQuote } from '../src/router/deliver.ts'

test('reply quote: a full reply is quoted with the replied-to message number, then the body', () => {
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: 'Use zod here' })
  assert.equal(withReplyQuote(m, 'ok'), '[reply to #5: "Use zod here"]\nok')
})

test('reply quote: a partial selection is marked as quoting', () => {
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: 'zod', replyQuoted: true })
  assert.equal(withReplyQuote(m, 'ok'), '[reply to #5, quoting: "zod"]\nok')
})

test('reply quote: a reply with no known message number says "reply to" only', () => {
  const m = textFrom('ok', { replyToId: null, replyToText: 'earlier' })
  assert.equal(withReplyQuote(m, 'ok'), '[reply to: "earlier"]\nok')
})

test('reply quote: a message that is not a reply, or a reply to media with no text, is not changed', () => {
  assert.equal(withReplyQuote(textFrom('hi'), 'hi'), 'hi')
  assert.equal(withReplyQuote(textFrom('hi', { replyToId: tgMsg(5), replyToText: null }), 'hi'), 'hi')
})

test('reply quote: text over 500 characters is cut to 500 and gets an ellipsis', () => {
  const long = 'a'.repeat(REPLY_QUOTE_MAX + 100)
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: long })
  const want = `[reply to #5: "${'a'.repeat(REPLY_QUOTE_MAX)}…"]\nok`
  assert.equal(withReplyQuote(m, 'ok'), want)
})

test('reply quote: text of exactly 500 characters is kept whole, without an ellipsis', () => {
  const exact = 'b'.repeat(REPLY_QUOTE_MAX)
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: exact })
  assert.equal(withReplyQuote(m, 'ok'), `[reply to #5: "${exact}"]\nok`)
})
