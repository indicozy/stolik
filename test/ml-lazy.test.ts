// The on-demand ML worker wrapper (src/addons/ml-worker/lazy.ts): the Python child is started by the first model request,
// stopped after an idle window, and a child that dies fails its in-flight requests without ending the wrapper. A fake child
// and a fake clock stand in for Python, so nothing runs here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { LazyWorker, type ChildLike } from '../src/addons/ml-worker/lazy.ts'

class FakeChild extends EventEmitter {
  written: string[] = []
  killed: string[] = []
  stdout = new EventEmitter()
  stdin = Object.assign(new EventEmitter(), {
    write: (data: string) => {
      this.written.push(data)
      return true
    },
  })
  kill(sig?: NodeJS.Signals) {
    this.killed.push(sig ?? 'SIGTERM')
    return true
  }
  reply(line: string) {
    this.stdout.emit('data', line + '\n')
  }
}

function harness(idleMs = 1000) {
  const children: FakeChild[] = []
  const out: string[] = []
  const logs: string[] = []
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const clock = {
    setTimeout: (fn: () => void) => {
      const h = nextTimer++
      timers.set(h, fn)
      return h
    },
    clearTimeout: (h: unknown) => {
      timers.delete(h as number)
    },
  }
  const worker = new LazyWorker({
    spawn: () => {
      const c = new FakeChild()
      children.push(c)
      return c as unknown as ChildLike
    },
    write: (line) => out.push(line),
    clock,
    idleMs,
    log: (m) => logs.push(m),
  })
  const fireIdle = () => {
    const fns = [...timers.values()]
    timers.clear()
    for (const fn of fns) fn()
  }
  return { worker, children, out, logs, timers, fireIdle }
}

const req = (id: number, op: string) => JSON.stringify({ id, op, payload: {} })

test('no child is spawned at start', () => {
  const h = harness()
  assert.equal(h.children.length, 0)
  assert.equal(h.worker.running, false)
})

test('status is answered locally, without a spawn', () => {
  const h = harness(2000)
  h.worker.onLine(req(1, 'status'))
  assert.equal(h.children.length, 0)
  assert.deepEqual(JSON.parse(h.out[0]), { id: 1, result: { models: [], running: false, idleUnloadSec: 2 } })
})

test('transcribe spawns one child, and its reply is forwarded unchanged', () => {
  const h = harness()
  h.worker.onLine(req(7, 'transcribe'))
  assert.equal(h.children.length, 1)
  assert.deepEqual(h.children[0].written, [req(7, 'transcribe') + '\n'])
  const reply = '{"id":7,"result":{"text":"hi"}}'
  h.children[0].reply(reply)
  assert.deepEqual(h.out, [reply])
})

test('two requests share one child', () => {
  const h = harness()
  h.worker.onLine(req(1, 'clean'))
  h.worker.onLine(req(2, 'generate'))
  assert.equal(h.children.length, 1)
  assert.equal(h.children[0].written.length, 2)
})

test('a partial reply line waits for its newline, and two lines in one chunk both come out', () => {
  const h = harness()
  h.worker.onLine(req(1, 'clean'))
  h.worker.onLine(req(2, 'clean'))
  const c = h.children[0]
  c.stdout.emit('data', '{"id":1,"res')
  assert.deepEqual(h.out, [])
  c.stdout.emit('data', 'ult":1}\n{"id":2,"result":2}\n')
  assert.deepEqual(h.out, ['{"id":1,"result":1}', '{"id":2,"result":2}'])
})

test('the idle timer kills the child after the last reply', () => {
  const h = harness()
  h.worker.onLine(req(1, 'transcribe'))
  h.worker.onLine(req(2, 'transcribe'))
  h.children[0].reply('{"id":1,"result":1}')
  assert.equal(h.timers.size, 0, 'request 2 still in flight: no timer')
  h.children[0].reply('{"id":2,"result":2}')
  assert.equal(h.timers.size, 1, 'idle timer armed after the last reply')
  h.fireIdle()
  assert.deepEqual(h.children[0].killed, ['SIGTERM'])
  assert.equal(h.worker.running, false)
})

test('a request after idle starts a new child', () => {
  const h = harness()
  h.worker.onLine(req(1, 'transcribe'))
  h.children[0].reply('{"id":1,"result":1}')
  h.fireIdle()
  h.worker.onLine(req(2, 'transcribe'))
  assert.equal(h.children.length, 2)
  assert.deepEqual(h.children[1].written, [req(2, 'transcribe') + '\n'])
})

test('a new request cancels the idle timer', () => {
  const h = harness()
  h.worker.onLine(req(1, 'transcribe'))
  h.children[0].reply('{"id":1,"result":1}')
  assert.equal(h.timers.size, 1)
  h.worker.onLine(req(2, 'transcribe'))
  assert.equal(h.timers.size, 0)
  assert.equal(h.children.length, 1)
})

test('child exit fails its in-flight requests, and the wrapper keeps working', () => {
  const h = harness()
  h.worker.onLine(req(1, 'transcribe'))
  h.worker.onLine(req(2, 'clean'))
  h.children[0].emit('exit', null, 'SIGKILL')
  assert.deepEqual(h.out.map((l) => JSON.parse(l)), [
    { id: 1, error: 'ml worker exited (signal SIGKILL); try again' },
    { id: 2, error: 'ml worker exited (signal SIGKILL); try again' },
  ])
  assert.equal(h.logs.filter((l) => l.startsWith('ml worker exited')).length, 1)
  h.worker.onLine(req(3, 'transcribe'))
  assert.equal(h.children.length, 2, 'a fresh child serves the next request')
  h.children[1].reply('{"id":3,"result":3}')
  assert.equal(h.out.at(-1), '{"id":3,"result":3}')
})

test('a spawn error answers the request and does not throw out of the wrapper', () => {
  const h = harness()
  h.worker.onLine(req(4, 'transcribe'))
  h.children[0].emit('error', new Error('spawn python ENOENT'))
  h.children[0].emit('exit', null, null)
  assert.equal(h.out.length, 1, 'one error reply, the exit after the error adds nothing')
  assert.match(JSON.parse(h.out[0]).error, /spawn error: spawn python ENOENT/)
})

test('an unknown op without a child does not spawn', () => {
  const h = harness()
  h.worker.onLine(req(5, 'nope'))
  assert.equal(h.children.length, 0)
  assert.deepEqual(JSON.parse(h.out[0]), { id: 5, error: 'unknown op nope' })
})

test('a malformed line gets a bad-request reply with a null id', () => {
  const h = harness()
  h.worker.onLine('{not json')
  assert.deepEqual(JSON.parse(h.out[0]), { id: null, error: 'bad request line' })
  assert.equal(h.children.length, 0)
})

test('stop kills a running child and resolves on its exit', async () => {
  const h = harness()
  h.worker.onLine(req(1, 'transcribe'))
  let done = false
  const p = h.worker.stop('SIGTERM').then(() => (done = true))
  assert.deepEqual(h.children[0].killed, ['SIGTERM'])
  assert.equal(done, false)
  h.children[0].emit('exit', null, 'SIGTERM')
  await p
  assert.equal(done, true)
  assert.deepEqual(JSON.parse(h.out[0]).error.startsWith('ml worker exited (signal SIGTERM)'), true)
})

test('stop with no child resolves at once', async () => {
  const h = harness()
  await h.worker.stop('SIGTERM')
  assert.equal(h.children.length, 0)
})
