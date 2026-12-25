import './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { onCtl } from '../src/router/handlers/socket.ts'
import { harness } from './helpers/fakes.ts'

// A socket connection that keeps what it was sent.
function conn() {
  const sent: any[] = []
  return { sent, c: { send: (m: object) => sent.push(m), end: () => {}, destroyed: false } }
}

const ZERO = { prompts: 0, asks: 0, spawns: 0, outbound: 0, inbound: 0 }

test('status: keeps the old fields and adds build, pid, ready, schema and busy', () => {
  const h = harness()
  h.router.build = 'abc1234 2026-12-25T10:00:00.000Z'
  h.router.schema = 7
  const { sent, c } = conn()
  onCtl(h.router, c, { cmd: 'status' })
  const r = sent[0]
  assert.equal(r.t, 'ctl_result')
  assert.equal(r.ok, true)
  assert.equal(r.locked, false)
  assert.equal(r.build, 'abc1234 2026-12-25T10:00:00.000Z')
  assert.equal(r.pid, process.pid)
  assert.equal(r.ready, false, 'not ready before the chat is polling')
  assert.equal(r.schema, 7)
  assert.deepEqual(r.busy, ZERO)
})

test('status: build is null when the router has no build id (run from source)', () => {
  const h = harness()
  const { sent, c } = conn()
  onCtl(h.router, c, { cmd: 'status' })
  assert.equal(sent[0].build, null)
})

test('status: busy counts prompts, asks, spawns, queued sends and inbound messages in flight', () => {
  const h = harness()
  const r = h.router as any
  r.pending.set('p1', {})
  r.pending.set('p2', {})
  r.asks.set('a1', {})
  r.spawns.set('s1', {})
  r.chatTrace.set(5, {})
  r.outboundPending = () => 3
  const { sent, c } = conn()
  onCtl(h.router, c, { cmd: 'status' })
  assert.deepEqual(sent[0].busy, { prompts: 2, asks: 1, spawns: 1, outbound: 3, inbound: 1 })
})

test('status: ready turns true when the chat reports it is polling', async () => {
  const h = harness()
  let started: (() => void) | null = null
  ;(h.chat as any).onStarted = (fn: () => void) => {
    started = fn
  }
  await h.router.start()
  assert.ok(started, 'the router registers a started callback')
  started!()
  const { sent, c } = conn()
  onCtl(h.router, c, { cmd: 'status' })
  assert.equal(sent[0].ready, true)
})
