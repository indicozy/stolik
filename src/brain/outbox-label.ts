// The text of an outbox part as the owner sees it. The part's body is kept without its visible id (the mark): the body is
// what is stored, logged, keyed and quoted. The mark, and the line of a possible repeat, are put in only on the way out.
import { CHAT_ID_ALPHABET } from './sessions.ts'

// Said in a part that may have reached the chat before: its send was cut off (a kill, a timeout) with no result.
export const REPEAT_NOTE = '(possible repeat)'

// Room left in every chunk for what the way out may add: `-xxx` in the label, the repeat note, and a note of a delay.
export const MARK_ROOM = 48

const MARK = `[${CHAT_ID_ALPHABET}]{3}`

// The text that goes to the chat: `[label] text` becomes `[label-mark] text`, with the repeat note after the label when
// an earlier send may have arrived. `heads` are the labels the body may start with (`[name-id]`, `[name]`). A body with
// none of them (a notice) shows no mark; a repeat is still said, at its start.
// `delayedMin`: the message goes out that many minutes late, and says so first ("(delayed 5 min)").
export function wireText(body: string, heads: readonly string[], mark: string | null, repeat: boolean, delayedMin: number | null = null): string {
  const notes = `${delayedMin === null ? '' : `(delayed ${delayedMin} min) `}${repeat ? `${REPEAT_NOTE} ` : ''}`
  const head = heads.find((h) => body.startsWith(`[${h}]`))
  if (head === undefined) return `${notes}${body}`
  const rest = body.slice(head.length + 2)
  return `[${head}${mark === null ? '' : `-${mark}`}]${notes ? ` ${notes.trimEnd()}` : ''}${rest}`
}

// The length of what stands before the text in a message of a session with one of these labels: `[label] ` or
// `[label-mark] `, and the notes of a delay and of a repeat when they follow. 0 when the text starts with none of them.
export function labelPrefixLength(text: string, heads: readonly string[]): number {
  for (const h of heads) {
    if (!text.startsWith(`[${h}`)) continue
    const m = new RegExp(`^(?:-${MARK})?\\] (?:\\(delayed \\d+ min\\) )?(?:\\(possible repeat\\) )?`).exec(text.slice(h.length + 1))
    if (m) return h.length + 1 + m[0].length
  }
  return 0
}
