// On-demand ML worker. The Python worker (ml/worker.py) runs only while ML requests are in flight or within the idle
// window after the last one. Requests come from the host on stdin, one JSON line each; replies go to stdout, one line
// each. Lines from the child are forwarded unchanged. A child that dies (killed, crashed, cannot start) fails its
// in-flight requests with an error reply, and the next request starts a fresh child. The wrapper itself never exits
// because of the child.
import { StringDecoder } from 'node:string_decoder'

export type ChildLike = {
  stdin: { write(data: string): unknown; on(ev: 'error', fn: (e: Error) => void): unknown }
  stdout: { on(ev: 'data', fn: (chunk: Buffer | string) => void): unknown }
  on(ev: 'exit', fn: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(ev: 'error', fn: (e: Error) => void): unknown
  kill(sig?: NodeJS.Signals): unknown
}

export type Clock = {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type LazyDeps = {
  spawn: () => ChildLike
  // One line out, without its newline.
  write: (line: string) => void
  clock: Clock
  idleMs: number
  log: (msg: string) => void
}

// The ops that need the models, so they start the child.
export const MODEL_OPS: ReadonlySet<string> = new Set(['transcribe', 'clean', 'generate'])

type Request = { id: number; op: string }

// Reads the id and op of a host request. Null when the line is not a request with an integer id and a string op.
function parseRequest(line: string): Request | null {
  let msg: unknown
  try {
    msg = JSON.parse(line)
  } catch {
    return null
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null
  const m = msg as Record<string, unknown>
  if (typeof m.id !== 'number' || !Number.isInteger(m.id)) return null
  if (typeof m.op !== 'string') return null
  return { id: m.id, op: m.op }
}

// The id of a reply line from the child, or null when the line has none.
function replyId(line: string): number | null {
  try {
    const m = JSON.parse(line) as { id?: unknown }
    return typeof m?.id === 'number' && Number.isInteger(m.id) ? m.id : null
  } catch {
    return null
  }
}

export class LazyWorker {
  private child: ChildLike | null = null
  private readonly inflight = new Set<number>()
  private idleTimer: unknown = null
  private stopWaiters: Array<() => void> = []

  private readonly deps: LazyDeps

  constructor(deps: LazyDeps) {
    this.deps = deps
  }

  // True while a Python child is running (in flight or within the idle window).
  get running(): boolean {
    return this.child !== null
  }

  // A line from the host's stdin (no newline).
  onLine(line: string): void {
    const req = parseRequest(line)
    if (!req) {
      this.deps.write(JSON.stringify({ id: null, error: 'bad request line' }))
      return
    }
    const { id, op } = req
    if (this.child === null) {
      if (op === 'status') {
        this.deps.write(
          JSON.stringify({ id, result: { models: [], running: false, idleUnloadSec: this.deps.idleMs / 1000 } }),
        )
        return
      }
      if (!MODEL_OPS.has(op)) {
        this.deps.write(JSON.stringify({ id, error: `unknown op ${op}` }))
        return
      }
    }
    this.cancelIdle()
    if (this.child === null) {
      try {
        this.startChild()
      } catch (e) {
        this.deps.log(`cannot start the ml worker: ${(e as Error).message}`)
        this.deps.write(JSON.stringify({ id, error: `ml worker cannot start: ${(e as Error).message}; try again` }))
        return
      }
    }
    const c = this.child as ChildLike
    this.inflight.add(id)
    try {
      c.stdin.write(line + '\n')
    } catch (e) {
      this.onChildGone(c, `stdin error: ${(e as Error).message}`)
    }
  }

  // Stops the child with sig. Resolves when it has exited (at once when none runs). In-flight requests still get their
  // error replies on the way out.
  stop(sig: NodeJS.Signals): Promise<void> {
    this.cancelIdle()
    const c = this.child
    if (c === null) return Promise.resolve()
    return new Promise((resolve) => {
      this.stopWaiters.push(resolve)
      c.kill(sig)
    })
  }

  private startChild(): void {
    const c = this.deps.spawn()
    this.child = c
    const decoder = new StringDecoder('utf8')
    let pending = ''
    c.stdout.on('data', (chunk) => {
      if (c !== this.child) return // a child we already stopped on idle
      pending += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      let i: number
      while ((i = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, i)
        pending = pending.slice(i + 1)
        if (line.trim() !== '') this.onChildLine(line)
      }
    })
    c.stdin.on('error', () => {
      // EPIPE when the child is already gone. Its exit event answers the in-flight requests.
    })
    c.on('exit', (code, signal) => this.onChildGone(c, signal !== null ? `signal ${signal}` : `code ${code}`))
    c.on('error', (e) => this.onChildGone(c, `spawn error: ${e.message}`))
    this.deps.log('ml worker started')
  }

  private onChildLine(line: string): void {
    const id = replyId(line)
    if (id !== null) this.inflight.delete(id)
    this.deps.write(line)
    if (this.inflight.size === 0) this.armIdle()
  }

  private onChildGone(c: ChildLike, why: string): void {
    if (c !== this.child) return // already handled (error and exit can both fire) or stopped on idle
    this.child = null
    this.cancelIdle()
    const ids = [...this.inflight]
    this.inflight.clear()
    this.deps.log(`ml worker exited (${why})${ids.length > 0 ? `; ${ids.length} request(s) failed` : ''}`)
    for (const id of ids) {
      this.deps.write(JSON.stringify({ id, error: `ml worker exited (${why}); try again` }))
    }
    const waiters = this.stopWaiters
    this.stopWaiters = []
    for (const w of waiters) w()
  }

  private armIdle(): void {
    this.cancelIdle()
    if (this.child === null) return
    this.idleTimer = this.deps.clock.setTimeout(() => this.onIdle(), this.deps.idleMs)
  }

  private onIdle(): void {
    this.idleTimer = null
    const c = this.child
    if (c === null || this.inflight.size > 0) return
    this.deps.log(`ml worker idle for ${this.deps.idleMs / 1000} s, stopping it`)
    this.child = null
    c.kill('SIGTERM')
  }

  private cancelIdle(): void {
    if (this.idleTimer !== null) {
      this.deps.clock.clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }
}
