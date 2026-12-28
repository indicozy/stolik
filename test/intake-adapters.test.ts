// The chat adapters ask the intake before anything else happens to an update: Telegram (messages, edits, taps, albums)
// and Discord (messages and taps). Each update has a unique key; 'drop' or a throw ends its handling; without an intake
// nothing changes. Telegram goes through grammY's handleUpdate with the Bot API as a transformer, so no network.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Telegram, ALBUM_WINDOW_MS } from '../src/adapters/chat/telegram.ts'
import { Discord, type DcGateway, type DcRest, type DiscordClient } from '../src/adapters/chat/discord.ts'
import type { ButtonPress, IntakeFn, Inbound } from '../src/brain/chat-types.ts'
import type { IntakeItem } from '../src/brain/messages-types.ts'

const OWNER = 111
const STRANGER = 777
const GROUP = -1001
const BOT = { id: 999, is_bot: true, first_name: 'bot', username: 'bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false }

const settle = () => new Promise((r) => setTimeout(r, 10))

// ---------- Telegram ----------

function tgAdapter() {
  const sent: Array<{ method: string; payload: Record<string, unknown> }> = []
  const transformer = async (_prev: unknown, method: string, payload: Record<string, unknown>) => {
    sent.push({ method, payload })
    if (method === 'sendMessage') return { message_id: 1, date: 1, chat: { id: Number(payload.chat_id), type: 'private' }, text: payload.text }
    return true
  }
  const tg = new Telegram('123:TEST', String(OWNER), [], String(OWNER), null, { botInfo: BOT as never, transformer })
  const inbound: Inbound[] = []
  const buttons: ButtonPress[] = []
  tg.onInbound(async (m) => { inbound.push(m) })
  tg.onButton(async (c) => { buttons.push(c) })
  const feed = (u: object) => (tg as unknown as { bot: { handleUpdate(u: unknown): Promise<void> } }).bot.handleUpdate(u)
  return { tg, sent, inbound, buttons, feed }
}

const from = (id: number) => ({ id, is_bot: false, first_name: id === STRANGER ? 'stranger' : 'owner' })
const privChat = { id: OWNER, type: 'private', first_name: 'owner' }
const groupChat = { id: GROUP, type: 'supergroup', title: 'g', is_forum: true }

const tgText = (updateId: number, messageId: number, text: string, chat: object = privChat, who = OWNER) => ({
  update_id: updateId,
  message: { message_id: messageId, date: 1, chat, from: from(who), text },
})
const tgEdit = (updateId: number, messageId: number, text: string) => ({
  update_id: updateId,
  edited_message: { message_id: messageId, date: 1, edit_date: 2, chat: privChat, from: from(OWNER), text },
})
const tgTap = (updateId: number, callbackId: string, who = OWNER) => ({
  update_id: updateId,
  callback_query: { id: callbackId, from: from(who), chat_instance: 'ci', data: 'x', message: { message_id: 5, date: 1, chat: privChat, text: 'menu' } },
})
const tgAlbumFile = (updateId: number, messageId: number, group: string) => ({
  update_id: updateId,
  message: { message_id: messageId, date: 1, chat: privChat, from: from(OWNER), media_group_id: group, photo: [{ file_id: `f${messageId}`, file_unique_id: `u${messageId}`, width: 10, height: 10 }] },
})

function recorder(verdict: 'handle' | 'drop' | 'throw-once' = 'handle') {
  const seen: IntakeItem[] = []
  let throwNext = verdict === 'throw-once'
  const fn: IntakeFn = (item) => {
    seen.push(item)
    if (throwNext) {
      throwNext = false
      throw new Error('intake down')
    }
    return verdict === 'drop' ? 'drop' : 'handle'
  }
  return { seen, fn }
}

test('telegram: a message is keyed by its chat and message id, and the handled inbound carries the key', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgText(1, 42, 'hello'))
  await settle()
  assert.equal(rec.seen.length, 1)
  assert.equal(rec.seen[0]!.kind, 'message')
  assert.equal(rec.seen[0]!.intakeKey, `tg:m:${OWNER}:42`)
  assert.equal(g.inbound.length, 1)
  assert.deepEqual(g.inbound[0]!.intakeKeys, [`tg:m:${OWNER}:42`])
})

test('telegram: an edit is keyed by its update id', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgEdit(7, 42, 'fixed'))
  await settle()
  assert.equal(rec.seen.length, 1)
  assert.equal(rec.seen[0]!.kind, 'edit')
  assert.equal(rec.seen[0]!.intakeKey, 'tg:e:7')
  assert.deepEqual(g.inbound[0]!.intakeKeys, ['tg:e:7'])
})

test('telegram: a tap is keyed by its callback id, and the press carries the key', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgTap(8, 'cbA'))
  await settle()
  assert.equal(rec.seen.length, 1)
  assert.equal(rec.seen[0]!.kind, 'press')
  assert.equal(rec.seen[0]!.intakeKey, 'tg:c:cbA')
  assert.equal(g.buttons.length, 1)
  assert.deepEqual(g.buttons[0]!.intakeKeys, ['tg:c:cbA'])
})

test('telegram: a group and a private message with the same number have different keys', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgText(1, 9, 'in private'))
  await g.feed(tgText(2, 9, 'in group', groupChat))
  await settle()
  assert.equal(rec.seen.length, 2)
  assert.notEqual(rec.seen[0]!.intakeKey, rec.seen[1]!.intakeKey)
  assert.equal(rec.seen[1]!.intakeKey, `tg:m:${GROUP}:9`)
})

test('telegram: two edits of one message have different keys', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgEdit(10, 42, 'first fix'))
  await g.feed(tgEdit(11, 42, 'second fix'))
  await settle()
  assert.equal(rec.seen.length, 2)
  assert.notEqual(rec.seen[0]!.intakeKey, rec.seen[1]!.intakeKey)
})

test('telegram: the intake runs before the handler, and before the album timer', async () => {
  const g = tgAdapter()
  const order: string[] = []
  g.tg.setIntake((item) => {
    order.push(`intake:${item.kind}`)
    return 'handle'
  })
  g.tg.onInbound(async (m) => {
    order.push(`handler:${m.kind}`)
  })
  await g.feed(tgText(1, 1, 'plain'))
  await g.feed(tgAlbumFile(2, 2, 'grp'))
  // The album is still being collected: the intake has seen its file, the handler has not.
  assert.equal(order.filter((s) => s === 'intake:message').length, 2)
  assert.equal(order.includes('handler:photo'), false)
  await new Promise((r) => setTimeout(r, ALBUM_WINDOW_MS + 200))
  assert.equal(order.filter((s) => s === 'handler:photo').length, 1)
  assert.ok(order.indexOf('handler:photo') > order.lastIndexOf('intake:message'))
})

test('telegram: an album of 3 files gives 3 intake items with one album key, and one inbound with 3 keys', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgAlbumFile(20, 30, 'album1'))
  await g.feed(tgAlbumFile(21, 31, 'album1'))
  await g.feed(tgAlbumFile(22, 32, 'album1'))
  await new Promise((r) => setTimeout(r, ALBUM_WINDOW_MS + 200))
  assert.equal(rec.seen.length, 3)
  const albumKeys = new Set(rec.seen.map((i) => (i.kind === 'press' ? null : i.albumKey)))
  assert.equal(albumKeys.size, 1)
  assert.notEqual([...albumKeys][0], null)
  assert.deepEqual(rec.seen.map((i) => i.intakeKey), [`tg:m:${OWNER}:30`, `tg:m:${OWNER}:31`, `tg:m:${OWNER}:32`])
  assert.equal(g.inbound.length, 1)
  assert.deepEqual(g.inbound[0]!.intakeKeys, [`tg:m:${OWNER}:30`, `tg:m:${OWNER}:31`, `tg:m:${OWNER}:32`])
  assert.equal(g.inbound[0]!.album?.length, 3)
})

test('telegram: drop, the message is not handled', async () => {
  const g = tgAdapter()
  g.tg.setIntake(recorder('drop').fn)
  await g.feed(tgText(1, 5, 'dropped'))
  await settle()
  assert.equal(g.inbound.length, 0)
})

test('telegram: drop, a tap is not handled but is still answered', async () => {
  const g = tgAdapter()
  g.tg.setIntake(recorder('drop').fn)
  await g.feed(tgTap(2, 'cbDrop'))
  await settle()
  assert.equal(g.buttons.length, 0)
  const answered = g.sent.filter((s) => s.method === 'answerCallbackQuery')
  assert.equal(answered.length, 1)
  assert.equal(answered[0]!.payload.callback_query_id, 'cbDrop')
})

test('telegram: a throw, the update is not handled and the next one is', async () => {
  const g = tgAdapter()
  g.tg.setIntake(recorder('throw-once').fn)
  await g.feed(tgText(1, 5, 'first'))
  await g.feed(tgText(2, 6, 'second'))
  await settle()
  assert.equal(g.inbound.length, 1)
  assert.equal(g.inbound[0]!.text, 'second')
  assert.deepEqual(g.inbound[0]!.intakeKeys, [`tg:m:${OWNER}:6`])
})

test('telegram: no intake set, the update is handled and carries no keys', async () => {
  const g = tgAdapter()
  await g.feed(tgText(1, 5, 'plain'))
  await g.feed(tgTap(2, 'cbPlain'))
  await settle()
  assert.equal(g.inbound.length, 1)
  assert.equal(g.inbound[0]!.intakeKeys, undefined)
  assert.equal(g.buttons.length, 1)
  assert.equal(g.buttons[0]!.intakeKeys, undefined)
})

test('telegram: another person`s message and tap never reach the intake', async () => {
  const g = tgAdapter()
  const rec = recorder()
  g.tg.setIntake(rec.fn)
  await g.feed(tgText(1, 5, 'stranger text', privChat, STRANGER))
  await g.feed(tgTap(2, 'cbStranger', STRANGER))
  await settle()
  assert.equal(rec.seen.length, 0)
  assert.equal(g.inbound.length, 0)
  assert.equal(g.buttons.length, 0)
})

// ---------- Discord ----------

const DM = '900000000000000005'
const OTHER_DM = '900000000000000006'
const OWNER_ID = '800000000000000001'
const STRANGER_ID = '800000000000000002'

// The REST answers the adapter needs for a DM; gateway events are injected by the test.
class Client implements DiscordClient {
  private readonly listeners = new Map<string, Array<(d: unknown) => unknown>>()
  readonly rest: DcRest
  readonly gateway: DcGateway

  constructor() {
    const req = (method: string) => async (route: string) => {
      if (method === 'post' && route === '/users/@me/channels') return { id: DM }
      if (method === 'post' && route.endsWith('/messages')) return { id: '1000000000000000001', channel_id: DM }
      return undefined
    }
    this.rest = { get: req('get'), post: req('post'), patch: req('patch'), put: req('put'), delete: req('delete') }
    this.gateway = {
      on: (event, fn) => {
        this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn])
      },
      connect: async () => {},
      destroy: async () => {},
    }
  }

  async emit(event: string, data: unknown): Promise<void> {
    await Promise.all((this.listeners.get(event) ?? []).map((fn) => fn(data)))
  }
}

function dcMessage(channel: string, id: string, author: string, content: string): unknown {
  return {
    id,
    channel_id: channel,
    author: { id: author, username: 'user', global_name: 'User', bot: false },
    content,
    type: 0,
    timestamp: '2026-11-18T00:00:00.000Z',
    attachments: [],
    mentions: [],
    mention_roles: [],
    embeds: [],
    pinned: false,
    tts: false,
    mention_everyone: false,
    edited_timestamp: null,
  }
}

function dcTap(interactionId: string, customId: string, who: string): unknown {
  return {
    id: interactionId,
    token: 'tok',
    application_id: 'app',
    type: 3,
    channel_id: DM,
    data: { custom_id: customId, component_type: 2 },
    user: { id: who, username: 'user', global_name: 'User', bot: false },
    message: { id: '1000000000000000050', channel_id: DM },
  }
}

function dcAdapter() {
  const client = new Client()
  const chat = new Discord(client, { ownerId: null, dmChannelId: DM })
  chat.setOwnerUserId(OWNER_ID)
  const inbound: Inbound[] = []
  const buttons: ButtonPress[] = []
  chat.onInbound(async (m) => { inbound.push(m) })
  chat.onButton(async (c) => { buttons.push(c) })
  return { client, chat, inbound, buttons }
}

test('discord: a message is keyed by its channel and message id, and the handled inbound carries the key', async () => {
  const d = dcAdapter()
  const rec = recorder()
  d.chat.setIntake(rec.fn)
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000050', OWNER_ID, 'hello'))
  await settle()
  assert.equal(rec.seen.length, 1)
  assert.equal(rec.seen[0]!.kind, 'message')
  assert.equal(rec.seen[0]!.intakeKey, `dc:m:${DM}:1000000000000000050`)
  assert.equal(d.inbound.length, 1)
  assert.deepEqual(d.inbound[0]!.intakeKeys, [`dc:m:${DM}:1000000000000000050`])
})

test('discord: the same message number in two channels has different keys', async () => {
  const d = dcAdapter()
  const rec = recorder()
  d.chat.setIntake(rec.fn)
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000050', OWNER_ID, 'one'))
  await d.client.emit('MESSAGE_CREATE', dcMessage(OTHER_DM, '1000000000000000050', OWNER_ID, 'two'))
  await settle()
  assert.equal(rec.seen.length, 2)
  assert.notEqual(rec.seen[0]!.intakeKey, rec.seen[1]!.intakeKey)
})

test('discord: a tap is keyed by its interaction id, and the press carries the key', async () => {
  const d = dcAdapter()
  const rec = recorder()
  d.chat.setIntake(rec.fn)
  await d.client.emit('INTERACTION_CREATE', dcTap('1000000000000000060', 'btn', OWNER_ID))
  await settle()
  assert.equal(rec.seen.length, 1)
  assert.equal(rec.seen[0]!.kind, 'press')
  assert.equal(rec.seen[0]!.intakeKey, 'dc:c:1000000000000000060')
  assert.equal(d.buttons.length, 1)
  assert.deepEqual(d.buttons[0]!.intakeKeys, ['dc:c:1000000000000000060'])
})

test('discord: the intake runs before the handler', async () => {
  const d = dcAdapter()
  const order: string[] = []
  d.chat.setIntake(() => {
    order.push('intake')
    return 'handle'
  })
  d.chat.onInbound(async () => {
    order.push('handler')
  })
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000051', OWNER_ID, 'hi'))
  await settle()
  assert.deepEqual(order, ['intake', 'handler'])
})

test('discord: drop, a message and a tap are not handled', async () => {
  const d = dcAdapter()
  d.chat.setIntake(recorder('drop').fn)
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000052', OWNER_ID, 'dropped'))
  await d.client.emit('INTERACTION_CREATE', dcTap('1000000000000000061', 'btn', OWNER_ID))
  await settle()
  assert.equal(d.inbound.length, 0)
  assert.equal(d.buttons.length, 0)
})

test('discord: a throw, the message is not handled and the next one is', async () => {
  const d = dcAdapter()
  d.chat.setIntake(recorder('throw-once').fn)
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000053', OWNER_ID, 'first'))
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000054', OWNER_ID, 'second'))
  await settle()
  assert.equal(d.inbound.length, 1)
  assert.equal(d.inbound[0]!.text, 'second')
})

test('discord: no intake set, the update is handled and carries no keys', async () => {
  const d = dcAdapter()
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000055', OWNER_ID, 'plain'))
  await d.client.emit('INTERACTION_CREATE', dcTap('1000000000000000062', 'btn', OWNER_ID))
  await settle()
  assert.equal(d.inbound.length, 1)
  assert.equal(d.inbound[0]!.intakeKeys, undefined)
  assert.equal(d.buttons.length, 1)
  assert.equal(d.buttons[0]!.intakeKeys, undefined)
})

test('discord: another person`s message and tap never reach the intake', async () => {
  const d = dcAdapter()
  const rec = recorder()
  d.chat.setIntake(rec.fn)
  await d.client.emit('MESSAGE_CREATE', dcMessage(DM, '1000000000000000056', STRANGER_ID, 'stranger'))
  await d.client.emit('INTERACTION_CREATE', dcTap('1000000000000000063', 'btn', STRANGER_ID))
  await settle()
  assert.equal(rec.seen.length, 0)
  assert.equal(d.inbound.length, 0)
  assert.equal(d.buttons.length, 0)
})

test('telegram: ackButton sends show_alert only with alert, and a plain ack sends what it always sent', async () => {
  const g = tgAdapter()
  // The fake transformer records each call but does not answer it ok, so the rejection is ignored: the payloads are the check.
  const ack = (...args: Parameters<typeof g.tg.ackButton>) => g.tg.ackButton(...args).catch(() => {})
  await ack('cbAlert', 'Popup text', { alert: true })
  await ack('cbToast', 'Toast text')
  await ack('cbPlain')
  await ack('cbNoAlert', 'Quiet text', { alert: false })
  const answered = g.sent.filter((s) => s.method === 'answerCallbackQuery')
  assert.deepEqual(
    answered.map((s) => s.payload),
    [
      { callback_query_id: 'cbAlert', text: 'Popup text', show_alert: true },
      { callback_query_id: 'cbToast', text: 'Toast text' },
      { callback_query_id: 'cbPlain' },
      { callback_query_id: 'cbNoAlert', text: 'Quiet text' },
    ],
  )
})
