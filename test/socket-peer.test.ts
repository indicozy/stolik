// Peer identity of router socket connections (finding 14): the ss listing parser, ancestry, the message gate, and on
// Linux a real connection from a child process, whose pid must come back as the peer.
import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { ancestry, claimHolds, gateMessage, parseSsRows, peerLookupSupported, peerPidFromSs, peerPidOf, sessionStateFrom, validPid, walkProcs, type GateChecks } from '../src/adapters/channel/peer.ts'
import { startSocketServer, closeSocketServer } from '../src/adapters/channel/server.ts'
import { SOCKET_PATH } from '../src/config.ts'
import type { LineConn } from '../src/adapters/channel/ipc.ts'
import type { Server } from 'node:net'

// `ss -xpeH` lines as Linux prints them: a server-side socket with its path, and the client's unnamed end.
const SS = [
  'u_str ESTAB 0 0 /run/user/1000/stolik.sock 6749074 * 6749073 users:(("node",pid=5000,fd=23))                      <-> ino:364587 dev:0/51',
  'u_str ESTAB 0 0 * 6749073 * 6749074 users:(("node",pid=5100,fd=12))                                                  <-> ino:364588 dev:0/51',
  'u_str LISTEN 0 511 /run/user/1000/stolik.sock 6700000 * 0 users:(("node",pid=5000,fd=20))',
].join('\n')

test('parseSsRows: local and peer inodes and the owner pid of each unix socket row', () => {
  const rows = parseSsRows(SS)
  assert.deepEqual(rows[0], { localIno: '6749074', peerIno: '6749073', owner: 5000 })
  assert.deepEqual(rows[1], { localIno: '6749073', peerIno: '6749074', owner: 5100 })
  assert.deepEqual(rows[2], { localIno: '6700000', peerIno: '0', owner: 5000 })
})

test('peerPidFromSs: the owner of the peer end, looked up from the accepted socket inode', () => {
  assert.equal(peerPidFromSs(SS, '6749074'), 5100, 'the accepted socket on the server side: its peer is the client')
  assert.equal(peerPidFromSs(SS, '6749073'), 5000, 'and the other way round')
  assert.equal(peerPidFromSs(SS, '9999999'), null, 'an unknown inode gives nothing')
})

test('parseSsRows: several fds of one process give that pid once per row', () => {
  const text = 'u_str ESTAB 0 0 /run/user/1000/stolik.sock 6749074 * 6749073 users:(("node",pid=5000,fd=23),("node",pid=5000,fd=24))'
  assert.deepEqual(parseSsRows(text)[0], { localIno: '6749074', peerIno: '6749073', owner: 5000 })
})

test('parseSsRows: a process name that holds the pid text is not read as the pid', () => {
  const text = 'u_str ESTAB 0 0 * 6749073 * 6749074 users:(("x",pid=1,fd=3",pid=5000,fd=23))'
  assert.deepEqual(parseSsRows(text)[0], { localIno: '6749073', peerIno: '6749074', owner: 5000 })
})

test('parseSsRows: entries that name two different pids give no owner', () => {
  const text = 'u_str ESTAB 0 0 * 6749073 * 6749074 users:(("node",pid=5000,fd=23),("node",pid=5001,fd=4))'
  assert.equal(parseSsRows(text)[0].owner, null)
})

test('parseSsRows: a users field that cannot be read without doubt gives no owner', () => {
  const text = 'u_str ESTAB 0 0 * 6749073 * 6749074 users:(("node",pid=5000,fd=23)'
  assert.equal(parseSsRows(text)[0].owner, null, 'the list is not closed')
})

test('peerPidFromSs: a peer that has already gone gives null', () => {
  const gone = 'u_str ESTAB 0 0 /run/user/1000/stolik.sock 6749074 * 6749073 users:(("node",pid=5000,fd=23))'
  assert.equal(peerPidFromSs(gone, '6749074'), null)
})

test('ancestry: the pid itself, then its parents, nearest first', () => {
  const chain = ancestry(process.pid)
  assert.equal(chain[0], process.pid)
  if (process.ppid > 1) assert.equal(chain[1], process.ppid)
})

test('claimHolds: the parent of this process holds, an unrelated pid does not', () => {
  if (process.ppid > 1) assert.equal(claimHolds(process.ppid, process.pid), true)
  assert.equal(claimHolds(1, process.pid), false, 'init is never a claim')
  assert.equal(claimHolds(999_999_999, process.pid), false)
})

test('validPid: positive safe integers only', () => {
  assert.equal(validPid(4242), 4242)
  for (const bad of [0, -1, 1.5, NaN, Infinity, '4242', null, undefined, 2 ** 60]) assert.equal(validPid(bad), null, String(bad))
})

// ---- the session check: inside / outside / unknown ---------------------------

test('walkProcs (Linux): the chain starts at the pid and is complete up to init', { skip: !peerLookupSupported() }, () => {
  const w = walkProcs(process.pid)
  assert.equal(w.chain[0].pid, process.pid)
  assert.equal(w.complete, true)
})

test('sessionStateFrom: a claude, opencode or pi host in the chain is inside', () => {
  for (const comm of ['claude', 'opencode', 'pi']) {
    assert.equal(sessionStateFrom({ chain: [{ pid: 10, comm: 'bash' }, { pid: 9, comm }], complete: true }, new Set()), 'inside', comm)
  }
})

test('sessionStateFrom: a router-known pid in the chain is inside, whatever it is called', () => {
  const walk = { chain: [{ pid: 10, comm: 'bash' }, { pid: 7, comm: 'bash' }, { pid: 5, comm: 'tmux: server' }], complete: true }
  assert.equal(sessionStateFrom(walk, new Set([7])), 'inside', 'the pane pid of a router-started session')
  assert.equal(sessionStateFrom(walk, new Set([5])), 'inside', 'a registered pid is matched wherever it sits')
  assert.equal(sessionStateFrom(walk, new Set([99])), 'outside', 'an unrelated known pid does not match')
})

test('sessionStateFrom: a normal shell, or one in a tmux server the router did not start, is outside', () => {
  const owner = { chain: [{ pid: 10, comm: 'zsh' }, { pid: 8, comm: 'tmux: server' }, { pid: 1, comm: 'systemd' }], complete: true }
  assert.equal(sessionStateFrom(owner, new Set([7])), 'outside')
})

test('sessionStateFrom: an incomplete walk with no match is unknown; a match still wins', () => {
  assert.equal(sessionStateFrom({ chain: [{ pid: 10, comm: 'bash' }], complete: false }, new Set()), 'unknown', 'a /proc read failed')
  assert.equal(sessionStateFrom({ chain: [{ pid: 10, comm: 'claude' }], complete: false }, new Set()), 'inside')
})

test('sessionStateFrom: an empty chain (start pid 1 or below) is unknown, not outside', () => {
  assert.equal(sessionStateFrom({ chain: [], complete: true }, new Set()), 'unknown')
})

test('peerLookupSupported: true exactly on Linux', () => {
  assert.equal(peerLookupSupported(), process.platform === 'linux')
})

// ---- the message gate -------------------------------------------------------

const never = () => false
const always = () => true
const outside = () => 'outside' as const
const inside = () => 'inside' as const
const unknown = () => 'unknown' as const
const checks = (over: Partial<GateChecks> = {}): GateChecks => ({ peerLookup: true, claimHolds: never, sessionOf: outside, ...over })

test('gateMessage: a claim that is not a positive integer is refused', () => {
  for (const bad of [0, -5, 2.5, 'x']) {
    const g = gateMessage({ t: 'hook', claudePid: bad }, 100, checks({ claimHolds: always }))
    assert.equal(g.ok, false, String(bad))
  }
})

test('gateMessage: a claim that is not the peer or its parent is refused; the right claim passes', () => {
  const claim = (c: number, p: number) => c === 777 && p === 100
  assert.equal(gateMessage({ t: 'register', claudePid: 777 }, 100, checks({ claimHolds: claim })).ok, true)
  assert.equal(gateMessage({ t: 'register', claudePid: 888 }, 100, checks({ claimHolds: claim })).ok, false)
})

test('gateMessage: an agentPid that is not a positive integer is refused', () => {
  for (const bad of [0, -5, 2.5, 'x']) {
    const g = gateMessage({ t: 'register', agentPid: bad }, 100, checks({ claimHolds: always }))
    assert.equal(g.ok, false, String(bad))
  }
})

test('gateMessage: an agentPid that is not the peer or its parent is refused; the right one passes', () => {
  const claim = (c: number, p: number) => c === 777 && p === 100
  assert.equal(gateMessage({ t: 'register', claudePid: null, agentPid: 777 }, 100, checks({ claimHolds: claim })).ok, true)
  assert.equal(gateMessage({ t: 'register', claudePid: null, agentPid: 888 }, 100, checks({ claimHolds: claim })).ok, false)
})

test('gateMessage: an unknown peer accepts an agentPid as before', () => {
  assert.equal(gateMessage({ t: 'register', agentPid: 888 }, null, checks({ claimHolds: never })).ok, true)
})

test('gateMessage: an unknown peer skips the claim check for other messages (as before)', () => {
  assert.equal(gateMessage({ t: 'hook', claudePid: 888 }, null, checks({ claimHolds: never })).ok, true)
  assert.equal(gateMessage({ t: 'reply', text: 'hi' }, null, checks()).ok, true)
  assert.equal(gateMessage({ t: 'ctl', cmd: 'status' }, null, checks()).ok, true)
  assert.equal(gateMessage({ t: 'ctl', cmd: 'lock' }, null, checks({ sessionOf: inside })).ok, true, 'lock is never gated')
})

test('gateMessage: ctl unlock, pair and pair_confirm from inside a session are refused with a reply', () => {
  for (const cmd of ['unlock', 'pair', 'pair_confirm']) {
    const g = gateMessage({ t: 'ctl', cmd }, 100, checks({ sessionOf: inside }))
    assert.equal(g.ok, false, cmd)
    assert.equal((g as any).reply?.ok, false, `${cmd} reply is a failure`)
    assert.equal((g as any).reply?.error, `${cmd} refused from inside a Claude session`, cmd)
  }
})

test('gateMessage: a shell outside a session may unlock and pair; lock is still allowed inside', () => {
  for (const cmd of ['unlock', 'pair', 'pair_confirm']) {
    assert.equal(gateMessage({ t: 'ctl', cmd }, 100, checks({ sessionOf: outside })).ok, true, cmd)
  }
  assert.equal(gateMessage({ t: 'ctl', cmd: 'lock' }, 100, checks({ sessionOf: inside })).ok, true)
})

test('gateMessage (Linux): an unknown caller pid refuses unlock, pair and pair_confirm with a reply', () => {
  for (const cmd of ['unlock', 'pair', 'pair_confirm']) {
    const g = gateMessage({ t: 'ctl', cmd }, null, checks())
    assert.equal(g.ok, false, cmd)
    assert.equal((g as any).reply?.ok, false, cmd)
    assert.equal((g as any).reply?.error, `${cmd} refused: could not check the caller`, cmd)
  }
})

test('gateMessage (Linux): a session check that could not tell refuses the gated commands', () => {
  for (const cmd of ['unlock', 'pair', 'pair_confirm']) {
    const g = gateMessage({ t: 'ctl', cmd }, 100, checks({ sessionOf: unknown }))
    assert.equal(g.ok, false, cmd)
    assert.equal((g as any).reply?.error, `${cmd} refused: could not check the caller`, cmd)
  }
})

test('gateMessage (platform without peer lookup): gated commands pass as before, the session check is not run', () => {
  let asked = false
  const c = checks({ peerLookup: false, sessionOf: () => ((asked = true), 'inside') })
  for (const cmd of ['unlock', 'pair', 'pair_confirm']) {
    assert.equal(gateMessage({ t: 'ctl', cmd }, null, c).ok, true, cmd)
  }
  assert.equal(asked, false)
})

// ---- a real connection (Linux) ---------------------------------------------

const onLinux = process.platform === 'linux'

test('peerPidOf: a connection from a child process reports the child pid (Linux)', { skip: !onLinux }, async () => {
  const drops: string[] = []
  const got: Array<{ conn: LineConn; msg: any }> = []
  const server: Server = await startSocketServer(
    (conn, msg) => got.push({ conn, msg }),
    () => {},
    SOCKET_PATH,
    { onDrop: (r) => drops.push(r) },
  )
  try {
    const child = spawn(process.execPath, ['-e', CLIENT, SOCKET_PATH, String(process.pid)], { stdio: 'ignore' })
    const deadline = Date.now() + 8000
    while (got.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    assert.equal(got.length, 1, `one message dispatched (drops: ${drops.join('; ')})`)
    const pid = await peerPidOf(got[0].conn.socket as any)
    assert.equal(pid, child.pid)
    child.kill()
  } finally {
    await closeSocketServer(server)
  }
})

test('startSocketServer: a child the router knows (a pane or session pid) cannot pair', { skip: !onLinux }, async () => {
  const drops: string[] = []
  const got: Array<{ conn: LineConn; msg: any }> = []
  let childPid = 0
  const server: Server = await startSocketServer(
    (conn, msg) => got.push({ conn, msg }),
    () => {},
    SOCKET_PATH,
    { onDrop: (r) => drops.push(r), knownPids: () => (childPid ? [childPid] : []) },
  )
  try {
    const child = spawn(process.execPath, ['-e', PAIR_CLIENT, SOCKET_PATH], { stdio: 'ignore' })
    childPid = child.pid ?? 0
    const deadline = Date.now() + 8000
    while (drops.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    assert.equal(got.length, 0, 'the pair message is not dispatched')
    assert.ok(drops.some((r) => r.includes('pair refused')), `dropped with a refusal (drops: ${drops.join('; ')})`)
    child.kill()
  } finally {
    await closeSocketServer(server)
  }
})

// The client claims its own pid, which is its own peer: the claim holds, and the message is dispatched.
const CLIENT = `
const net = require('net')
const s = net.createConnection(process.argv[1])
s.on('connect', () => s.write(JSON.stringify({ t: 'ctl', cmd: 'status', claudePid: process.pid }) + '\\n'))
setTimeout(() => process.exit(0), 4000)
`

const PAIR_CLIENT = `
const net = require('net')
const s = net.createConnection(process.argv[1])
s.on('connect', () => s.write(JSON.stringify({ t: 'ctl', cmd: 'pair' }) + '\\n'))
setTimeout(() => process.exit(0), 4000)
`
