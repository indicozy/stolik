// The read_message tool of the channel server: the text of an earlier chat message, read from stolik's own chat log (the
// same text `stolik chat get` prints). The channel process reads the config and the log root itself, like the CLI does,
// so no router round trip is needed. Kept apart from channel.ts (which starts the stdio server when it loads).
import { homedir } from 'node:os'
import { chatLogRoot, currentTgConfig } from '../../config.ts'
import { CHAT_MAX_CHAIN, chatGetLines, parseMessageRef, safeHomeInternal } from '../../cli/chat.ts'

export const READ_MESSAGE_TOOL = {
  name: 'read_message',
  description:
    'Read an earlier message from the owner\'s chat log: a Telegram id, tg:<id>, or a t.me link to the home chat. chain: also read the messages it replies to, up to 10 steps. Returns the same text as `stolik chat get`.',
  inputSchema: {
    type: 'object',
    properties: {
      ref: { type: 'string', description: 'A message id (7068 or tg:7068) or a t.me link.' },
      chain: { type: 'integer', minimum: 0, maximum: CHAT_MAX_CHAIN, description: 'Reply steps to read after the message (0 to 10).' },
    },
    required: ['ref'],
  },
} as const

export type ReadMessageDeps = {
  // The chat log folder (the config's logRoot, ~/ expanded). Throws when the config is bad.
  logRoot: () => string
  // The home chat's internal number for t.me/c/<n> links, or null.
  homeInternal: () => string | null
}

export const defaultReadMessageDeps: ReadMessageDeps = {
  logRoot: () => chatLogRoot(currentTgConfig(), homedir()),
  homeInternal: safeHomeInternal,
}

export type ReadMessageResult = { text: string; isError: boolean }

// Runs the tool for its arguments. Never throws: every failure is an error result with a message.
export function readMessageTool(args: Record<string, unknown>, deps: ReadMessageDeps = defaultReadMessageDeps): ReadMessageResult {
  const fail = (text: string): ReadMessageResult => ({ text: `read_message failed: ${text}`, isError: true })
  const ref = args.ref
  if (typeof ref !== 'string' || !ref.trim()) return fail('ref is required (a message id or a t.me link)')
  const chain = args.chain ?? 0
  if (typeof chain !== 'number' || !Number.isInteger(chain) || chain < 0 || chain > CHAT_MAX_CHAIN) {
    return fail(`chain must be a whole number from 0 to ${CHAT_MAX_CHAIN}`)
  }
  const parsed = parseMessageRef(ref.trim(), deps.homeInternal())
  if (parsed === null) return fail(`not a message id: ${ref} (use 7068, tg:7068 or a t.me link)`)
  if ('error' in parsed) return fail(parsed.error)
  let root: string
  try {
    root = deps.logRoot()
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
  const lines = chatGetLines(root, parsed.id, chain)
  if (lines === null) return { text: `${parsed.id} is not in the chat log`, isError: true }
  return { text: lines.join('\n'), isError: false }
}
