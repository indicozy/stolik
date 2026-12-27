// Kill points for the crash harness. A crashPoint call does nothing unless STOLIK_CRASH_TEST=1 and STOLIK_CRASH_AT is
// set to a point name, optionally with the pass to kill on: "<name>" or "<name>:<n>" (n defaults to 1). The n-th pass of
// that point sends SIGKILL to this process. Both variables are read once, when this module loads.
export const CRASH_POINTS = [
  'intake:before-insert', 'intake:after-insert',
  'prepare:download-mid', 'prepare:after-download', 'prepare:transcribe-mid', 'prepare:after-commit',
  'route:after-step', 'command:after-step', 'command:after-effect',
  'spawn:after-token', 'spawn:after-start',
  'deliver:after-step', 'deliver:after-send', 'deliver:after-handed',
  'outbox:after-enqueue', 'outbox:part-before-send', 'outbox:part-after-send', 'outbox:after-part-record',
  'press:after-insert', 'press:after-claim', 'press:after-effect',
  'prune:mid',
] as const

export type CrashPointName = (typeof CRASH_POINTS)[number]

type Armed = { name: CrashPointName; pass: number }

function readArmed(env: NodeJS.ProcessEnv): Armed | null {
  if (env.STOLIK_CRASH_TEST !== '1' || !env.STOLIK_CRASH_AT) return null
  // Point names contain a colon, so the pass count is only the part after the last one, and only when it is digits.
  const at = env.STOLIK_CRASH_AT
  const cut = at.lastIndexOf(':')
  const tail = cut === -1 ? '' : at.slice(cut + 1)
  const hasPass = /^\d+$/.test(tail)
  const name = hasPass ? at.slice(0, cut) : at
  const pass = hasPass ? Number(tail) : 1
  if (!(CRASH_POINTS as readonly string[]).includes(name) || pass < 1) return null
  return { name: name as CrashPointName, pass }
}

const armed = readArmed(process.env)
let passes = 0

export function crashPoint(name: CrashPointName): void {
  if (!armed || armed.name !== name) return
  passes += 1
  if (passes === armed.pass) process.kill(process.pid, 'SIGKILL')
}
