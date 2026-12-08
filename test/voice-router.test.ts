// The router's voice path (plan 3.2, design §4.12): a voice note becomes the echo of its raw transcript (no cleanup, no
// toggle), and the chat log keeps that transcript. Fake addons port and fake Telegram (no files are downloaded).
import './helpers/isolate.ts'
import { tgMsg } from '../src/adapters/chat/tg-ids.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChatLine } from '../src/brain/chatlog.ts'
import type { AddonInfo, AddonsPort, ChatLogPort } from '../src/ports.ts'
import { OWNER, harness } from './helpers/fakes.ts'

class RecordingLog implements ChatLogPort {
  readonly lines: ChatLine[] = []
  append(line: ChatLine): void {
    this.lines.push(line)
  }
  attachmentPath(): null {
    return null
  }
  recentExchanges(): ChatLine[] {
    return []
  }
}

// A voice addon and a cleanup addon, as fakes: the raw text, and what the cleanup makes of it.
class VoiceAddons implements AddonsPort {
  private readonly raw: string
  private readonly cleaned: { text: string; unpolished: boolean }
  cleanCalls = 0

  constructor(raw: string, cleaned: { text: string; unpolished: boolean }) {
    this.raw = raw
    this.cleaned = cleaned
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  list(): AddonInfo[] {
    return []
  }
  async setEnabled(): Promise<string | null> {
    return null
  }
  async general(): Promise<string | null> {
    return null
  }
  async media(): Promise<{ addon: string; text: string }> {
    return { addon: 'voice', text: this.raw }
  }
  async cleanText(): Promise<{ text: string; unpolished: boolean }> {
    this.cleanCalls++
    return this.cleaned
  }
}

const VOICE = {
  kind: 'voice' as const,
  messageId: tgMsg(77),
  text: '',
  replyToId: null,
  forwarded: false,
  from: 'owner',
  fromId: OWNER,
  fileRef: 'file-1',
  fileSize: 4000,
}

function voiceHarness(addons: AddonsPort) {
  const log = new RecordingLog()
  const h = harness({ chatLog: log, addons })
  // The voice file is not downloaded in tests: the addon gets a path, which is all it needs.
  h.chat.download = async () => {}
  return { ...h, log }
}

test('voice: the echo shows the raw transcript with no toggle, and the chat log keeps it', async () => {
  const addons = new VoiceAddons('um so the the meeting is at four', { text: 'So the meeting is at four.', unpolished: false })
  const h = voiceHarness(addons)
  await h.router.start()
  await h.chat.inbound(VOICE)
  const echo = h.chat.sent.find((s) => s.text.startsWith('🎙'))
  assert.ok(echo, 'an echo was sent')
  assert.equal(echo.text, '🎙 "um so the the meeting is at four"')
  assert.deepEqual(echo.opts?.rows, [])
  const line = h.log.lines.find((l) => l.dir === 'in')
  assert.equal(line?.text, 'um so the the meeting is at four')
  assert.equal(addons.cleanCalls, 0, 'no cleanup runs')
})

test('voice: a toggle on an echo the router does not remember says it expired', async () => {
  const h = voiceHarness(new VoiceAddons('x', { text: 'x', unpolished: false }))
  await h.router.start()
  await h.chat.callback({ pressId: 'cb-9', data: 'vt:tg:999:raw', message: tgMsg(5), from: OWNER })
  assert.deepEqual(h.chat.answers.at(-1), { id: 'cb-9', text: 'Expired.' })
})
