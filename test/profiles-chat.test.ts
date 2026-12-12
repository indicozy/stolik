// Stage 3a (docs/plan-profiles.md): choosing a profile from chat. The `@name` word after /new in a folder topic, the
// `new <project> @name:` and `<alias> <project>:` prefixes, the default profile of an unattended start, the /profiles
// reply, the start message's profile and capability line, and the prefix kinds for profile words. Fakes only.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseGeneral, parsePrefix } from '../src/brain/prefixes.ts'
import { profileByWord, profilesText, resolveProfiles } from '../src/brain/profiles.ts'
import { unavailableLine } from '../src/brain/capabilities.ts'
import { newTopic } from '../src/brain/topics.ts'
import { tgChat, tgMsg, tgThread } from '../src/adapters/chat/tg-ids.ts'
import { FakeAgent, HOME, flush, harness, textFrom } from './helpers/fakes.ts'

const STOLIK = `${HOME}/stolik`
const GROUP = -1001234567890
const THREAD = 100
const topicChat = { kind: 'home' as const, id: tgChat(GROUP), thread: tgThread(THREAD) }
const MODEL = 'basalt-qwen4/Qwen4 35B A3B'

// The config the tests share: one user profile (opencode, a model with spaces, an alias); the default is claude unless named.
function config(defaultProfile?: string) {
  return resolveProfiles({
    defaultAgent: 'claude',
    defaultProfile,
    profiles: { 'qwen-local': { engine: 'opencode', model: MODEL, aliases: ['qw'] } },
  })
}

// A direct-message router (General) with the STOLIK folder trusted and both engines faked.
function dm(defaultProfile?: string) {
  const opencodeAgent = new FakeAgent()
  const h = harness({ opencodeAgent, profiles: config(defaultProfile) })
  return { h, opencodeAgent }
}

async function started(defaultProfile?: string) {
  const d = dm(defaultProfile)
  await d.h.router.start()
  d.h.agent.trusted.add(STOLIK)
  d.h.platform.dirs.add(STOLIK)
  return d
}

// A group router with the STOLIK folder topic (thread 100) and the same profiles.
async function topicRouter(defaultProfile?: string, extra: Parameters<typeof harness>[0] = {}) {
  const opencodeAgent = new FakeAgent()
  const h = harness({ opencodeAgent, groupId: tgChat(GROUP), profiles: config(defaultProfile), quotaRefusal: async () => null, ...extra })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.router.topics.push(newTopic(tgThread(THREAD), 'stolik', 'stolik', STOLIK))
  return { h, opencodeAgent }
}

const startMessages = (texts: string[]) => texts.filter((t) => t.startsWith('🆕 Starting new instance'))

test('new <project> @qwen-local: text starts the opencode profile at once, with no buttons', async () => {
  const { h, opencodeAgent } = await started()
  await h.chat.inbound(textFrom('new stolik @qwen-local: hi', { messageId: tgMsg(1) }))
  assert.deepEqual(opencodeAgent.startedSessions, [{ project: 'stolik', dir: STOLIK, extra: [] }])
  assert.deepEqual(h.agent.startedSessions, [])
  assert.equal(h.chat.sent.some((s) => s.text.endsWith('read-only or full?')), false, 'no harness question')
})

test('new <project> @nope: text replies that the profile is unknown and starts nothing', async () => {
  const { h, opencodeAgent } = await started()
  await h.chat.inbound(textFrom('new stolik @nope: hi', { messageId: tgMsg(2) }))
  assert.deepEqual(h.chat.texts(), ['No profile named nope. /profiles lists them.'])
  assert.deepEqual(opencodeAgent.startedSessions, [])
  assert.deepEqual(h.agent.startedSessions, [])
})

test('/new @qwen-local text in a folder topic starts that profile with the text', async () => {
  const { h, opencodeAgent } = await topicRouter()
  await h.chat.inbound(textFrom('/new @qwen-local fix the build', { chat: topicChat, messageId: tgMsg(3) }))
  await flush()
  assert.deepEqual(opencodeAgent.startedSessions, [{ project: 'stolik', dir: STOLIK, extra: [] }])
  assert.deepEqual(h.agent.startedSessions, [])
})

test('/new @nope in a folder topic replies with the unknown-profile text and starts nothing', async () => {
  const { h, opencodeAgent } = await topicRouter()
  await h.chat.inbound(textFrom('/new @nope fix the build', { chat: topicChat, messageId: tgMsg(4) }))
  await flush()
  assert.deepEqual(h.chat.texts(), ['No profile named nope. /profiles lists them.'])
  assert.deepEqual(opencodeAgent.startedSessions, [])
  assert.deepEqual(h.agent.startedSessions, [])
})

// A group router with the STOLIK folder topic and no user profiles: only the built-in claude profile exists.
async function claudeOnlyTopicRouter() {
  const h = harness({ groupId: tgChat(GROUP), profiles: resolveProfiles({ defaultAgent: 'claude' }), quotaRefusal: async () => null })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.router.topics.push(newTopic(tgThread(THREAD), 'stolik', 'stolik', STOLIK))
  return h
}

test('no user profiles: /new @src/app.ts fix in a folder topic starts claude and the text keeps the @word', async () => {
  const h = await claudeOnlyTopicRouter()
  await h.chat.inbound(textFrom('/new @src/app.ts fix', { chat: topicChat, messageId: tgMsg(5) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 1)
  const delivered = h.router.spawns.get(STOLIK)?.items.map((i) => i.content) ?? []
  assert.ok(delivered.some((t) => t.includes('@src/app.ts fix')), `delivered: ${JSON.stringify(delivered)}`)
})

test('no user profiles: /new @someone hi in a folder topic starts the claude session', async () => {
  const h = await claudeOnlyTopicRouter()
  await h.chat.inbound(textFrom('/new @someone hi', { chat: topicChat, messageId: tgMsg(6) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 1)
  assert.equal(h.chat.texts().some((t) => t.startsWith('No profile named')), false)
})

test('a user profile is configured: /new @someone hi replies that the profile is unknown and starts nothing', async () => {
  const { h, opencodeAgent } = await topicRouter()
  await h.chat.inbound(textFrom('/new @someone hi', { chat: topicChat, messageId: tgMsg(7) }))
  await flush()
  assert.deepEqual(h.chat.texts(), ['No profile named someone. /profiles lists them.'])
  assert.deepEqual(opencodeAgent.startedSessions, [])
  assert.deepEqual(h.agent.startedSessions, [])
})

test('alias qw <project>: text starts qwen-local; oc <project>: text still starts the opencode profile', async () => {
  const { h, opencodeAgent } = await started()
  await h.chat.inbound(textFrom('qw stolik: hi', { messageId: tgMsg(5) }))
  assert.deepEqual(opencodeAgent.startedSessions, [{ project: 'stolik', dir: STOLIK, extra: [] }])
  assert.equal(startMessages(h.chat.texts())[0].includes('profile qwen-local'), true)

  // A second project: the first one already has a live session, so a message to it would go there.
  const OTHER = `${HOME}/other`
  h.agent.trusted.add(OTHER)
  h.platform.dirs.add(OTHER)
  await h.chat.inbound(textFrom('oc other: hi', { messageId: tgMsg(6) }))
  assert.deepEqual(opencodeAgent.startedSessions[1], { project: 'other', dir: OTHER, extra: [] })
  assert.equal(startMessages(h.chat.texts())[1].includes('profile qwen-local'), false, 'oc is the implicit opencode profile')
  assert.deepEqual(h.agent.startedSessions, [])
})

test('a plain topic message with no live session starts the default profile: claude when unset', async () => {
  const { h, opencodeAgent } = await topicRouter(undefined, { startWhenNoSession: true })
  await h.chat.inbound(textFrom('hello there', { chat: topicChat, messageId: tgMsg(7) }))
  await flush()
  assert.equal(h.agent.startedSessions.length, 1)
  assert.deepEqual(opencodeAgent.startedSessions, [])
})

test('a plain topic message with no live session starts the default profile: qwen-local when defaultProfile is set', async () => {
  const { h, opencodeAgent } = await topicRouter('qwen-local', { startWhenNoSession: true })
  await h.chat.inbound(textFrom('hello there', { chat: topicChat, messageId: tgMsg(8) }))
  await flush()
  assert.deepEqual(opencodeAgent.startedSessions, [{ project: 'stolik', dir: STOLIK, extra: [] }])
  assert.deepEqual(h.agent.startedSessions, [])
})

// A default profile on the pi engine, with no pi agent in this router: an unattended start falls back to claude.
function piDefaultProfiles() {
  return resolveProfiles({
    defaultAgent: 'claude',
    defaultProfile: 'pi-local',
    profiles: { 'pi-local': { engine: 'pi', model: 'qwen', quota: 'none', pi: { baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 32768, maxTokens: 4096, apiKeyEnv: null, autoResume: false } } },
  })
}

test('a plain topic message, default profile on pi with no pi agent: claude starts and the Claude quota gate is asked', async () => {
  let asked = 0
  const h = harness({ profiles: piDefaultProfiles(), groupId: tgChat(GROUP), startWhenNoSession: true, quotaRefusal: async () => { asked++; return null } })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.router.topics.push(newTopic(tgThread(THREAD), 'stolik', 'stolik', STOLIK))
  await h.chat.inbound(textFrom('hello there', { chat: topicChat, messageId: tgMsg(30) }))
  await flush()
  assert.equal(asked, 1, 'the claude start is gated by the Claude quota')
  assert.equal(h.agent.startedSessions.length, 1)
  assert.equal(h.chat.texts().some((t) => t.includes('not available')), false)
})

test('/new @pi-local hi in a folder topic with no pi agent: replies not available and starts nothing', async () => {
  const h = harness({ profiles: piDefaultProfiles(), groupId: tgChat(GROUP), quotaRefusal: async () => null })
  await h.router.start()
  h.agent.trusted.add(STOLIK)
  h.platform.dirs.add(STOLIK)
  h.router.topics.push(newTopic(tgThread(THREAD), 'stolik', 'stolik', STOLIK))
  await h.chat.inbound(textFrom('/new @pi-local hi', { chat: topicChat, messageId: tgMsg(31) }))
  await flush()
  assert.ok(h.chat.texts().some((t) => t.includes('not available')), `got: ${JSON.stringify(h.chat.texts())}`)
  assert.equal(h.agent.startedSessions.length, 0)
  assert.equal(h.router.spawns.has(STOLIK), false)
})

test('/profiles lists every profile, marks the default, and shows the model with spaces and the alias', async () => {
  const { h } = await started('qwen-local')
  await h.chat.inbound(textFrom('/profiles', { messageId: tgMsg(9) }))
  assert.deepEqual(h.chat.texts(), [
    [
      `qwen-local (default): opencode, model ${MODEL}, aliases qw`,
      'claude: claude, engine default',
      'opencode: opencode, engine default, aliases oc',
    ].join('\n'),
  ])
  assert.equal(profilesText(config('qwen-local')), h.chat.texts()[0])
})

test('the start message names a non-claude profile and gives the Not available line; the claude start is unchanged', async () => {
  const { h } = await started()
  await h.chat.inbound(textFrom('qw stolik: hi', { messageId: tgMsg(10) }))
  const qwen = startMessages(h.chat.texts())[0]
  assert.match(qwen, /^🆕 Starting new instance \S+ \(stolik, profile qwen-local\)…\n/)
  assert.equal(qwen.endsWith('\nNot available with opencode: approvals, photos, /compact, resume.'), true)

  // The implicit claude start: a bare name, no profile, no gap line.
  const d = await started()
  await d.h.chat.inbound(textFrom('new stolik @claude: hi', { messageId: tgMsg(11) }))
  const plain = startMessages(d.h.chat.texts())[0]
  assert.match(plain, /^🆕 Starting new instance \S+ \(stolik\)…$/)
  assert.equal(plain.includes('Not available'), false)
})

test('profile words: a built-in word wins over an alias, an alias needs a name, and profileByWord matches names and aliases', () => {
  const aliases = ['qw']
  assert.deepEqual(parsePrefix('qw stolik: hi', aliases), { kind: 'profile', word: 'qw', name: 'stolik', body: 'hi' })
  assert.deepEqual(parseGeneral('QW Stolik, hi', aliases), { kind: 'profile', word: 'qw', name: 'Stolik', body: 'hi' })
  assert.equal(parsePrefix('qw stolik: hi'), null, 'no aliases given: not a prefix')
  assert.equal(parsePrefix('qw: hi', aliases), null, 'an alias with no name is not a prefix')
  assert.equal(parsePrefix('qwerty stolik: hi', aliases), null, 'the alias must end at a word boundary')

  assert.deepEqual(parsePrefix('new stolik: hi', ['new']), { kind: 'new', name: 'stolik', body: 'hi' }, 'built-in new wins')
  assert.deepEqual(parsePrefix('oc stolik: hi', ['oc']), { kind: 'oc', name: 'stolik', body: 'hi' }, 'built-in oc wins')

  const resolved = config()
  assert.equal(profileByWord(resolved, 'QW')?.name, 'qwen-local')
  assert.equal(profileByWord(resolved, 'qwen-local')?.name, 'qwen-local')
  assert.equal(profileByWord(resolved, 'oc')?.name, 'opencode')
  assert.equal(profileByWord(resolved, 'nope'), null)
})

test('an alias that is a built-in prefix word is refused at config load', () => {
  assert.throws(
    () => resolveProfiles({ defaultAgent: 'claude', profiles: { x: { engine: 'opencode', aliases: ['new'] } } }),
    /built-in prefix word/,
  )
})

test('unavailableLine: claude has every feature; opencode and pi name what they lack', () => {
  assert.equal(unavailableLine('claude'), null)
  assert.equal(unavailableLine('opencode'), 'Not available with opencode: approvals, photos, /compact, resume.')
  assert.equal(unavailableLine('pi'), 'Not available with pi: approvals, photos, /compact.')
})

