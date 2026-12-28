// `/keepwarm [length|status]` (the router command, typed in the chat). A pure reader: no I/O, so the router and the tests
// share it. A bare word or `status` asks for the status; a length (`90m`, `8h`, `2h30m`) from 1 minute to 24 hours is
// passed on as typed. `off` is refused: it would switch keep-warm off for every session, so it is only for the terminal.

export type KeepwarmCommand =
  | { kind: 'status' }
  | { kind: 'length'; length: string; minutes: number }
  | { kind: 'refuse'; text: string }

const LENGTH_RE = /^(?:(\d+)h)?(?:(\d+)m)?$/i
const MIN_MINUTES = 1
const MAX_MINUTES = 24 * 60
const GENERIC_REFUSAL = 'Use /keepwarm status, or /keepwarm with a length from 1 minute to 24 hours, such as 90m, 8h or 2h30m.'

export function parseKeepwarmCommand(arg: string): KeepwarmCommand {
  const word = arg.trim()
  if (word === '' || word.toLowerCase() === 'status') return { kind: 'status' }
  if (word.toLowerCase() === 'off') return { kind: 'refuse', text: 'Keep-warm off is only for the terminal: it would switch keep-warm off for every session.' }
  const m = LENGTH_RE.exec(word)
  if (!m || word === '') return { kind: 'refuse', text: GENERIC_REFUSAL }
  const minutes = (m[1] ? Number(m[1]) * 60 : 0) + (m[2] ? Number(m[2]) : 0)
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) return { kind: 'refuse', text: 'Keep-warm length must be from 1 minute to 24 hours, such as 90m, 8h or 2h30m.' }
  return { kind: 'length', length: word.toLowerCase(), minutes }
}
