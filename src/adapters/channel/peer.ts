// Who is on the other end of a router socket connection (finding 14). Linux only, and cheap: the accepted socket's inode
// comes from its fd, `ss -xpeH` gives the peer's inode, and the same listing names the pid that owns the peer's end.
// macOS and any failure give null. Callers then accept what the socket file allows: startSocketServer keeps the socket
// at 0600 and that is the only check on those platforms.
import { execFile } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import type { Socket } from 'node:net'
import { parseProcStat } from '../platform/linux-proc.ts'

const MAX_HOPS = 15
const peerCache = new WeakMap<Socket, Promise<number | null>>()

// Whether this platform can name the peer of a socket at all. Only Linux can (ss and /proc).
export function peerLookupSupported(): boolean {
  return process.platform === 'linux'
}

// The pid at the far end of an accepted connection, or null when it cannot be read. Cached per connection.
export function peerPidOf(socket: Socket): Promise<number | null> {
  if (!peerLookupSupported()) return Promise.resolve(null)
  let p = peerCache.get(socket)
  if (!p) {
    p = resolvePeer(socket)
    peerCache.set(socket, p)
  }
  return p
}

async function resolvePeer(socket: Socket): Promise<number | null> {
  // The accepted socket's fd (Node keeps it on the handle). Read now: the fd goes away when the client does.
  const fd = (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd
  if (typeof fd !== 'number') return null
  let ino: string
  try {
    const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/fd/${fd}`))
    if (!m) return null
    ino = m[1]
  } catch {
    return null
  }
  const listing = await ss()
  return listing === null ? null : peerPidFromSs(listing, ino)
}

function ss(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('ss', ['-xpeH'], { timeout: 3000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : stdout)
    })
  })
}

type SsRow = { localIno: string | null; peerIno: string | null; owner: number | null }

const isIno = (s: string | undefined): s is string => s !== undefined && /^\d+$/.test(s)

const USERS_OPEN = ' users:('
// The end of one `("name",pid=N,fd=N)` entry. A name is free text and may hold this same shape, so a match counts only
// when the entry really ends there: followed by the next entry or by the closing paren of the list.
const ENTRY_END = /,pid=(\d+),fd=\d+\)/g

// The owner pid from the text after ' users:(' of one row. Null unless every entry that ends properly names one pid.
function ownerOf(users: string): number | null {
  if (!users.startsWith('("')) return null
  const pids = new Set<number>()
  let closed = false
  for (const m of users.matchAll(ENTRY_END)) {
    const after = users.slice(m.index + m[0].length)
    if (after.startsWith(',("')) pids.add(Number(m[1]))
    else if (/^\)(\s|$)/.test(after)) {
      pids.add(Number(m[1]))
      closed = true
    }
  }
  return closed && pids.size === 1 ? [...pids][0] : null
}

// One row per unix socket in `ss -xpeH` output: "Netid State Recv-Q Send-Q Local Peer [users:((...pid=N...))] ..."
// where an address is a path or '*', and each may be followed by its inode.
export function parseSsRows(text: string): SsRow[] {
  const rows: SsRow[] = []
  for (const line of text.split('\n')) {
    const cut = line.indexOf(USERS_OPEN)
    const head = (cut === -1 ? line : line.slice(0, cut)).trim().split(/\s+/)
    const addr = head.slice(4)
    if (addr.length < 2) continue
    let i = 1 // addr[0] is the local address
    const localIno = isIno(addr[i]) ? addr[i++] : null
    i++ // peer address
    const peerIno = isIno(addr[i]) ? addr[i] : null
    const owner = cut === -1 ? null : ownerOf(line.slice(cut + USERS_OPEN.length))
    rows.push({ localIno, peerIno, owner })
  }
  return rows
}

// The owner pid of the peer of the socket whose inode is `localIno`, from an `ss -xpeH` listing. Pure.
export function peerPidFromSs(text: string, localIno: string): number | null {
  const rows = parseSsRows(text)
  const mine = rows.find((r) => r.localIno === localIno)
  if (!mine || mine.peerIno === null) return null
  const other = rows.find((r) => r.localIno === mine.peerIno)
  return other?.owner ?? null
}

// `pid` and its parents, nearest first, up to MAX_HOPS. Empty when /proc cannot be read.
export function ancestry(pid: number): number[] {
  const out: number[] = []
  let cur = pid
  for (let hop = 0; hop < MAX_HOPS && cur > 1; hop++) {
    out.push(cur)
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${cur}/stat`, 'utf8'))
      if (!parsed) break
      cur = parsed.ppid
    } catch {
      break
    }
  }
  return out
}

// A process in the parent chain: its pid and its executable name (/proc/<pid>/comm).
export type ProcLink = { pid: number; comm: string }
// The parent chain of a pid, nearest first. `complete` is false when a /proc read failed or the hop limit was reached
// before init: then the chain may be missing its top.
export type ProcWalk = { chain: ProcLink[]; complete: boolean }

// Walks `pid` and its parents, reading /proc. The classification of the chain is sessionStateFrom (pure).
export function walkProcs(pid: number): ProcWalk {
  const chain: ProcLink[] = []
  let cur = pid
  for (let hop = 0; ; hop++) {
    if (cur <= 1) return { chain, complete: true }
    if (hop === MAX_HOPS) return { chain, complete: false }
    let comm: string
    let ppid: number
    try {
      comm = readFileSync(`/proc/${cur}/comm`, 'utf8').trim()
      const parsed = parseProcStat(readFileSync(`/proc/${cur}/stat`, 'utf8'))
      if (!parsed) return { chain, complete: false }
      ppid = parsed.ppid
    } catch {
      return { chain, complete: false }
    }
    chain.push({ pid: cur, comm })
    cur = ppid
  }
}

// The executables that host a Claude Code, opencode or pi session.
const HOST_COMMS = new Set(['claude', 'opencode', 'pi'])

// inside: a session host or a router-known pid is the caller or one of its parents. outside: the whole chain was read and
// none matched. unknown: the chain was cut short (a /proc read failed or the hop limit was reached) and nothing matched.
export type SessionState = 'inside' | 'outside' | 'unknown'

// Classifies a parent chain. `known` holds the pids the router registered or started: the registered session and agent
// pids, and the pane pids of the tmux sessions it spawned (never a tmux server pid, which a user's own tmux shares). Pure.
export function sessionStateFrom(walk: ProcWalk, known: ReadonlySet<number>): SessionState {
  if (walk.chain.length === 0) return 'unknown'
  if (walk.chain.some((l) => HOST_COMMS.has(l.comm) || known.has(l.pid))) return 'inside'
  return walk.complete ? 'outside' : 'unknown'
}

// The session state of a connection's pid, reading /proc.
export function sessionOf(pid: number, known: ReadonlySet<number>): SessionState {
  return sessionStateFrom(walkProcs(pid), known)
}

// A claimed pid is honest when it is the peer or one of the peer's ancestors (the channel server and the hooks are
// children of the claude process that claims them).
export function claimHolds(claimed: number, peer: number): boolean {
  return ancestry(peer).includes(claimed)
}

// A pid as sent in a message: a positive integer, or null when the message carries none.
export function validPid(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null
}

// ctl commands that a Claude session may not send (see gateMessage).
const GATED_FROM_SESSION = new Set(['unlock', 'pair', 'pair_confirm'])

export type Gate = { ok: true } | { ok: false; reason: string; reply?: object }

// The checks gateMessage may make. `peerLookup` says whether this platform can name the peer at all: where it cannot,
// the gated commands pass as they always did; where it can, a caller that is unknown or cannot be checked is refused.
export type GateChecks = {
  peerLookup: boolean
  claimHolds: (claimed: number, peer: number) => boolean
  sessionOf: (pid: number) => SessionState
}

// Decides whether one socket message is dispatched. `peer` is the connection's pid, or null when unknown (then the
// claim cannot be checked and the message is accepted, as on macOS). Pure apart from the injected checks.
export function gateMessage(msg: any, peer: number | null, checks: GateChecks): Gate {
  if (!msg || typeof msg !== 'object') return { ok: true }
  // A claimed pid (claudePid, agentPid) must be a positive integer and the caller or one of its parents.
  for (const field of ['claudePid', 'agentPid'] as const) {
    if (msg[field] === undefined || msg[field] === null) continue
    const claimed = validPid(msg[field])
    if (claimed === null) return { ok: false, reason: `${String(msg.t)}: ${field} is not a positive integer` }
    if (peer !== null && !checks.claimHolds(claimed, peer)) {
      return { ok: false, reason: `${String(msg.t)}: ${field} ${claimed} is not the caller or its parent (caller ${peer})` }
    }
  }
  // Unlock and pairing are refused from inside a Claude session, so a session cannot lift the kill switch it is under
  // or make a new owner. Lock is allowed. Where the caller can be named, a caller that cannot be checked is refused too.
  if (msg.t === 'ctl' && GATED_FROM_SESSION.has(msg.cmd) && checks.peerLookup) {
    const couldNotCheck: Gate = {
      ok: false,
      reason: `ctl ${msg.cmd} refused: could not check the caller`,
      reply: { t: 'ctl_result', ok: false, error: `${msg.cmd} refused: could not check the caller` },
    }
    if (peer === null) return couldNotCheck
    const state = checks.sessionOf(peer)
    if (state === 'unknown') return couldNotCheck
    if (state === 'inside') {
      return { ok: false, reason: `ctl ${msg.cmd} refused: caller runs inside a Claude session`, reply: { t: 'ctl_result', ok: false, error: `${msg.cmd} refused from inside a Claude session` } }
    }
  }
  return { ok: true }
}
