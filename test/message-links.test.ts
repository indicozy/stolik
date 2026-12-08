// t.me message links: parsing (cli/chat.ts parseMessageRef, homeChatInternal), the read_message tool, and the links the
// router inlines into a delivered message (deliver.ts linkedLines, withReplyQuote).
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeChatInternal, parseMessageRef } from '../src/cli/chat.ts'
import { jsonlLine, newChatLine, type ChatLine } from '../src/brain/chatlog.ts'
import { linkedLines, LINKED_MAX, REPLY_QUOTE_MAX, withReplyQuote } from '../src/router/deliver.ts'
import { readMessageTool, type ReadMessageDeps } from '../src/adapters/channel/read-message.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { textFrom } from './helpers/fakes.ts'
import { ISOLATED_ROOT } from './helpers/isolate.ts'

const HOME = '1234567890'

function logRoot(name: string, lines: ChatLine[]): string {
  const root = join(ISOLATED_ROOT, name)
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'log'), { recursive: true })
  writeFileSync(join(root, 'log', '2026-12.jsonl'), lines.map(jsonlLine).join(''))
  return root
}
const inLine = (id: number, text: string): ChatLine =>
  newChatLine({ ts: Date.UTC(2026, 11, 8, 10, 0), dir: 'in', kind: 'text', text, tg_message_id: tgMsg(id) })

test('home chat: config homeId, then config groupId, then the stored id', () => {
  assert.equal(homeChatInternal({ groupId: null, chat: { telegram: { homeId: `tg:-100${HOME}` } } } as never), HOME)
  assert.equal(homeChatInternal({ groupId: Number(`-100${HOME}`), chat: undefined } as never), HOME)
  assert.equal(homeChatInternal({ groupId: null, chat: undefined } as never, `tg:-100${HOME}`), HOME)
  assert.equal(homeChatInternal({ groupId: null, chat: undefined } as never, null), null)
})

test('link parsing: /c/<home>/<msg> and the topic form both name the home chat', () => {
  assert.deepEqual(parseMessageRef(`https://t.me/c/${HOME}/7121`, HOME), { id: tgMsg(7121), via: 'home' })
  assert.deepEqual(parseMessageRef(`t.me/c/${HOME}/5/7121?single`, HOME), { id: tgMsg(7121), via: 'home' })
  assert.deepEqual(parseMessageRef(`https://t.me/c/${HOME}/7121/`, HOME), { id: tgMsg(7121), via: 'home' })
})

test('link parsing: a /c/ link to another chat is refused', () => {
  assert.deepEqual(parseMessageRef('https://t.me/c/999/7121', HOME), {
    error: 'that link is to another chat; stolik only has its own chat log',
  })
})

test('link parsing: with no known home chat, any /c/ link is accepted and looked up in the log', () => {
  assert.deepEqual(parseMessageRef('https://t.me/c/999/7121', null), { id: tgMsg(7121), via: 'home' })
})

test('link parsing: a public username link is accepted as a username ref; query strings are dropped', () => {
  assert.deepEqual(parseMessageRef('https://t.me/somegroup/88?comment=1', HOME), { id: tgMsg(88), via: 'username' })
  assert.deepEqual(parseMessageRef('tg:7068', HOME), { id: tgMsg(7068), via: 'id' })
  assert.equal(parseMessageRef('https://t.me/c/abc/1', HOME), null)
})

const deps = (lines: ChatLine[], home: string | null = HOME): ReadMessageDeps => ({
  logRoot: () => logRoot('msg-links-tool', lines),
  homeInternal: () => home,
})

test('read_message: a found message returns its text', () => {
  const r = readMessageTool({ ref: `https://t.me/c/${HOME}/7121` }, deps([inLine(7121, 'deploy at noon')]))
  assert.equal(r.isError, false)
  assert.match(r.text, /deploy at noon/)
})

test('read_message: a message not in the log is an error result', () => {
  const r = readMessageTool({ ref: '9' }, deps([inLine(7121, 'x')]))
  assert.equal(r.isError, true)
  assert.match(r.text, /not in the chat log/)
})

test('read_message: a bad ref, a bad chain and another chat are error results', () => {
  assert.equal(readMessageTool({ ref: 'nope' }, deps([])).isError, true)
  assert.equal(readMessageTool({ ref: '7', chain: 99 }, deps([])).isError, true)
  const other = readMessageTool({ ref: 'https://t.me/c/999/7121' }, deps([]))
  assert.equal(other.isError, true)
  assert.match(other.text, /another chat/)
})

test('read_message: a missing ref is an error result', () => {
  assert.equal(readMessageTool({}, deps([])).isError, true)
})

test('linked lines: a found and a missing home link, in order, after the message text', () => {
  const log = new Map([[tgMsg(7121), 'the plan']])
  const text = `see https://t.me/c/${HOME}/7121 and https://t.me/c/${HOME}/9999`
  assert.deepEqual(linkedLines(text, HOME, (id) => log.get(id) ?? null), [
    `[linked #7121: "the plan"]`,
    `[linked #9999: not in the chat log]`,
  ])
})

test('linked lines: links to other chats are skipped, duplicates count once, at most three are inlined', () => {
  const links = [7001, 7002, 7003, 7004, 7005].map((n) => `https://t.me/c/${HOME}/${n}`).join(' ')
  const text = `https://t.me/c/999/1 https://t.me/c/${HOME}/7001 https://t.me/c/${HOME}/7001 ${links}`
  const out = linkedLines(text, HOME, () => 'x')
  assert.equal(out.length, LINKED_MAX)
  assert.deepEqual(out, ['[linked #7001: "x"]', '[linked #7002: "x"]', '[linked #7003: "x"]'])
})

test('linked lines: nothing is inlined when the home chat is not known', () => {
  assert.deepEqual(linkedLines(`https://t.me/c/${HOME}/7121`, null, () => 'x'), [])
})

test('linked text is cut like a reply quote', () => {
  const long = 'a'.repeat(REPLY_QUOTE_MAX + 10)
  const [line] = linkedLines(`https://t.me/c/${HOME}/7121`, HOME, () => long)
  assert.equal(line, `[linked #7121: "${'a'.repeat(REPLY_QUOTE_MAX)}…"]`)
})

test('withReplyQuote: linked lines sit between the reply quote and the body', () => {
  const m = textFrom('ok', { replyToId: tgMsg(5), replyToText: 'Use zod here' })
  assert.equal(
    withReplyQuote(m, 'ok', ['[linked #7121: "plan"]']),
    '[reply to #5: "Use zod here"]\n[linked #7121: "plan"]\nok',
  )
  assert.equal(withReplyQuote(textFrom('ok'), 'ok', ['[linked #1: "a"]']), '[linked #1: "a"]\nok')
  assert.equal(withReplyQuote(textFrom('ok'), 'ok'), 'ok')
})
