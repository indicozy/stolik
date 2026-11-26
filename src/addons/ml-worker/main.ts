// ML worker addon (plan 3.1). A service addon: it provides nothing to users, and the voice, voice-cleanup and digest
// addons call its ops through the host. The Python worker (ml/worker.py) speaks the addon protocol, so this wrapper
// starts it with the ML venv's Python on demand: the first transcribe, clean or generate request starts it, and it
// exits after STOLIK_ML_IDLE_MS (default 10 min) without a request in flight. Between requests only this small Node
// process runs, so the models and their CUDA libs take no memory. The host's payload.deadline (epoch ms) reaches the
// worker unchanged, because request lines are passed through as they are. See lazy.ts.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LazyWorker, type ChildLike } from './lazy.ts'

// The repo's ml folder, three levels up from this file (src/addons/ml-worker or dist/addons/ml-worker). An installed copy
// needs STOLIK_ML_PYTHON and STOLIK_ML_WORKER instead (packaging, plan P).
const ML_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'ml')
const python = process.env.STOLIK_ML_PYTHON ?? join(ML_DIR, '.venv', 'bin', 'python')
const worker = process.env.STOLIK_ML_WORKER ?? join(ML_DIR, 'worker.py')

const DEFAULT_IDLE_MS = 600_000 // the same as the models' unload time in worker.py
const envIdle = Number(process.env.STOLIK_ML_IDLE_MS)
const idleMs = process.env.STOLIK_ML_IDLE_MS !== undefined && Number.isFinite(envIdle) && envIdle >= 0 ? envIdle : DEFAULT_IDLE_MS

const MAX_REQUEST_CHARS = 1 << 20

const lazy = new LazyWorker({
  spawn: () =>
    spawn(python, ['-I', worker], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, HF_HOME: process.env.HF_HOME ?? '/mnt/ai_models/hf' },
    }) as unknown as ChildLike,
  write: (line) => {
    process.stdout.write(line + '\n')
  },
  clock: {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  },
  idleMs,
  log: (msg) => {
    process.stderr.write(`ml-worker: ${msg}\n`)
  },
})

// Host requests arrive as lines on stdin. A partial line waits for its newline.
process.stdin.setEncoding('utf8')
let pending = ''
process.stdin.on('data', (chunk: string) => {
  pending += chunk
  let i: number
  while ((i = pending.indexOf('\n')) !== -1) {
    const line = pending.slice(0, i)
    pending = pending.slice(i + 1)
    if (line.trim() !== '') lazy.onLine(line)
  }
  if (pending.length > MAX_REQUEST_CHARS) {
    pending = ''
    process.stdout.write(JSON.stringify({ id: null, error: 'request line longer than 1 MB' }) + '\n')
  }
})

// Stops the worker (and frees its GPU memory), then exits: as soon as the worker is gone, or after 3 s at the latest.
let stopping = false
function shutdown(sig: NodeJS.Signals): void {
  if (stopping) return
  stopping = true
  const timer = setTimeout(() => process.exit(0), 3000)
  void lazy.stop(sig).then(() => {
    clearTimeout(timer)
    process.exit(0)
  })
}

// The host stops an addon with SIGTERM. Pass it on, so the worker and its GPU memory go with it.
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => shutdown(sig))
process.stdin.on('end', () => shutdown('SIGTERM'))
