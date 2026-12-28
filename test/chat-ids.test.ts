// The short chat id shown next to a session's name (chatId, labelOf): stable, 3 characters, shown on sent messages,
// on the short quote of the session's own message (both prefixes), on the resume button, and on a reply to a dead session.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeConn, flush, harness, textFrom } from './helpers/fakes.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { chatId, labelOf } from '../src/brain/sessions.ts'
import { stampSessionId } from '../src/brain/msgmap.ts'
import { withReplyQuote } from '../src/router/deliver.ts'
import { routeInbound, type RouteCtx } from '../src/router/state.ts'
import type { Session } from '../src/router/state.ts'

const ALPHABET = /^[23456789abcdefghjkmnpqrstuvwxyz]{3}$/
const PROJ = '/home/test/proj'
const SID = 'sess-chat-ids'

test('chatId: 3 characters from the alphabet, the same for the same session id, and different for another', () => {
  const id = chatId(SID)
  assert.match(id, ALPHABET)
  assert.equal(chatId(SID), id)
  assert.notEqual(chatId('another-session'), id)
  for (const bad of ['0', '1', 'i', 'l', 'o']) assert.ok(!id.includes(bad))
})

test('labelOf: the bare name without a backend session id, name-id with one', () => {
  assert.equal(labelOf({ name: 'vault', backendSessionId: null }), 'vault')
  assert.equal(labelOf({ name: 'vault', backendSessionId: SID }), `vault-${chatId(SID)}`)
})

test('stampSessionId: the session id of a context stamp; none when it is the text null or missing', () => {
  assert.equal(stampSessionId(`${SID}:0`), SID)
  assert.equal(stampSessionId(`${SID}:3`), SID)
  assert.equal(stampSessionId('null:0'), null)
  assert.equal(stampSessionId(undefined), null)
})

test('a sent message carries the label once a hook has set the backend session id', async () => {
  const h = harness()
  await h.router.start()
  h.platform.dirs.add(PROJ)
  const conn = new FakeConn()
  h.agent.receive(conn, { t: 'register', claudePid: 4343, cwd: PROJ })
  await flush()
  const s = h.router.registry.list()[0]
  assert.equal(s.backendSessionId, null)
  h.agent.receive(conn, { t: 'hook', event: 'SessionStart', claudePid: 4343, cwd: PROJ, payload: { session_id: SID } })
  await flush()
  h.agent.receive(conn, { t: 'reply', reqId: 'c1', text: 'hello', kind: 'response' })
  await flush()
  const label = labelOf({ name: s.name, backendSessionId: SID })
  assert.ok(h.chat.sent.some((m) => m.text.startsWith(`[${label}] `)), `no message starts with [${label}]`)
})

test('a reply to the own message: the short quote drops the label prefix, and the older dotted and name prefixes too', () => {
  const own = { name: 'proj', backendSessionId: SID }
  const body = 'a'.repeat(20)
  for (const sep of ['-', '·']) {
    const labelled = textFrom('ok', { replyToId: tgMsg(5), replyToText: `[proj${sep}${chatId(SID)}] ${body}` })
    assert.equal(withReplyQuote(labelled, 'ok', [], own), `[reply to #5 (your message): "${body}"]\nok`)
  }
  const old = textFrom('ok', { replyToId: tgMsg(5), replyToText: `[proj] ${body}` })
  assert.equal(withReplyQuote(old, 'ok', [], own), `[reply to #5 (your message): "${body}"]\nok`)
})

test('a reply to a dead session names it with its chat id, taken from the message', () => {
  const live = [] as Session[]
  const dead = { status: 'dead' as const, name: 'beta', backendSessionId: SID }
  const r = routeInbound('hi', 0, ctxWith(live, dead))
  assert.equal(r.type, 'error')
  assert.match((r as { text: string }).text, new RegExp(`^\\[beta-${chatId(SID)}\\] is no longer running\\.`))
  const bare = routeInbound('hi', 0, ctxWith(live, { status: 'dead', name: 'beta', backendSessionId: null }))
  assert.match((bare as { text: string }).text, /^\[beta\] is no longer running\./)
})

function ctxWith(live: Session[], replyTo: RouteCtx['replyTo']): RouteCtx {
  return { live, replyTo, attachment: false, forwarded: false, resolveProject: () => ({ status: 'none' }) }
}
