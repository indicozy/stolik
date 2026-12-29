// The text of an outbox part as the owner sees it. The part's body is kept without its visible id (the mark): the body is
// what is stored, logged, keyed and quoted. The mark, and the line of a possible repeat, are put in only on the way out.
// Said in a part that may have reached the chat before: its send was cut off (a kill, a timeout) with no result.
export const REPEAT_NOTE = '(possible repeat)'

// Room left in every chunk for what the way out may add: `-xxx` in the label, the repeat note, and a note of a delay.
export const MARK_ROOM = 48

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
