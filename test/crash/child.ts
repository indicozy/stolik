// The child of the crash harness, started with child_process.fork by test/crash/run.ts. It refuses to start unless the
// harness armed it and its state folder is inside the temp folder the parent passed. It has no chat token in its
// environment. The chat and the agent are the parent's: this process only asks them over the IPC channel.
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IntakeItem } from '../../src/brain/messages-types.ts'
import { crashPoint } from '../../src/router/crashpoint.ts'
import type { ChildReply, ChildReq, FakeUpdate } from './world.ts'

// The intake key, as the ledger types it (one per update, unique).
type IntakeKey = IntakeItem['intakeKey']

type ParentMsg ={ t: 'updates'; items: FakeUpdate[] } | { t: 'reply'; rid: number; body: ChildReply | null }
type ChildMsg = { t: 'hello' } | { t: 'settled' } | { t: 'req'; rid: number; body: ChildReq }

const STATE = process.env.STOLIK_CRASH_STATE ?? ''
const ROOT = process.env.STOLIK_CRASH_ROOT ?? ''

// Refuse before anything is opened. The state folder must be inside the temp folder, not the temp folder itself or a
// sibling whose name starts the same way.
function refusal(): string | null {
  if (process.env.STOLIK_CRASH_TEST !== '1') return 'STOLIK_CRASH_TEST is not 1'
  if (!ROOT || !STATE) return 'no state folder or temp folder was passed'
  const rel = relative(resolve(ROOT), resolve(STATE))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return `state folder ${STATE} is outside the temp folder`
  return null
}

const why = refusal()
if (why) {
  process.stderr.write(`crash child refused: ${why}\n`)
  process.exit(2)
}

const stateDir = resolve(STATE)
mkdirSync(stateDir, { recursive: true, mode: 0o700 })

function send(msg: ChildMsg): void {
  if (!process.send) throw new Error('no IPC channel')
  process.send(msg)
}

// Requests to the parent, answered by rid. A null answer means the parent stays silent; the run times out then.
const waiting = new Map<number, (body: ChildReply | null) => void>()
let nextRid = 0
function request(body: ChildReq): Promise<ChildReply | null> {
  const rid = ++nextRid
  return new Promise(resolveReply => {
    waiting.set(rid, resolveReply)
    send({ t: 'req', rid, body })
  })
}

// The intake mode: each update's key is written once, then the update is confirmed. Other modes go beside this one,
// each as its own function, when the message store lands.
async function runIntakeOnly(items: FakeUpdate[]): Promise<void> {
  const db = new DatabaseSync(join(stateDir, 'intake.db'))
  db.exec('CREATE TABLE IF NOT EXISTS intake (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, text TEXT NOT NULL)')
  const known = db.prepare('SELECT 1 FROM intake WHERE key = ?')
  const insert = db.prepare('INSERT INTO intake (key, text) VALUES (?, ?)')
  for (const u of items) {
    const key: IntakeKey = u.key
    if (!known.get(key)) {
      crashPoint('intake:before-insert')
      insert.run(key, u.text)
      crashPoint('intake:after-insert')
    }
    await request({ t: 'confirm', upTo: u.id })
  }
  db.close()
}

process.on('message', (m: ParentMsg) => {
  if (m.t === 'reply') {
    const done = waiting.get(m.rid)
    waiting.delete(m.rid)
    done?.(m.body)
    return
  }
  if (m.t === 'updates') {
    void runIntakeOnly(m.items).then(() => send({ t: 'settled' }))
  }
})
// The parent ends a run by closing the channel.
process.on('disconnect', () => process.exit(0))

send({ t: 'hello' })
