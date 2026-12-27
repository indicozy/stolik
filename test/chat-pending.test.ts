// `stolik chat pending`: the messages the router has not finished with.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openMessages } from '../src/adapters/messages-sqlite.ts'
import { next } from '../src/brain/inbox.ts'
import { parseChatArgs, pendingLines } from '../src/cli/chat.ts'
import { SESSION, message, press } from './helpers/messages-contract.ts'

test('pending: one line per open message with what it waits for, its session and a short text', () => {
  const at = new Date(2026, 11, 27, 9, 5).getTime()
  const s = openMessages(':memory:', { next, now: () => at })
  const a = s.intake(message('k1', 'tg:1', `one\ntwo ${'x'.repeat(200)}`), at).id
  s.intake(press('k2', 'tg:2'), at)
  s.apply(a, { event: { t: 'prepared' } }, at)
  s.apply(a, { event: { t: 'routed', target: SESSION } }, at)
  s.wait(a, 'starting', null, at)
  const lines = pendingLines(s.open())
  assert.equal(lines.length, 2)
  assert.match(lines[0] ?? '', /^2026-12-27 09:05\S* tg:1 starting s: one two x{72}…$/)
  assert.match(lines[1] ?? '', /tg:2 received: \(tap\)$/)
})

test('pending takes no arguments', () => {
  assert.deepEqual(parseChatArgs(['pending']), { cmd: 'pending' })
  assert.match(String(parseChatArgs(['pending', 'x'])), /usage/)
})
