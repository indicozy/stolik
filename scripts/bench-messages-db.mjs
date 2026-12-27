// Measures one commit of the message store's kind on a disk: median and p99 of 500 single inserts, for synchronous FULL and
// NORMAL. Usage: node scripts/bench-messages-db.mjs <dir>. It makes its own folder in <dir> and removes it again.
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = process.argv[2]
if (!dir) {
  console.error('usage: node scripts/bench-messages-db.mjs <dir>')
  process.exit(2)
}
const COMMITS = 500
const body = JSON.stringify({ text: 'x'.repeat(400) })
const root = mkdtempSync(join(dir, 'bench-messages-'))
try {
  for (const mode of ['FULL', 'NORMAL']) {
    const db = new DatabaseSync(join(root, `${mode}.db`))
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = ${mode}; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)`)
    const insert = db.prepare('INSERT INTO t (body) VALUES (?)')
    const ms = []
    for (let i = 0; i < COMMITS; i++) {
      const from = performance.now()
      insert.run(body)
      ms.push(performance.now() - from)
    }
    db.close()
    ms.sort((a, b) => a - b)
    const at = (q) => (ms[Math.floor(ms.length * q)] ?? 0).toFixed(2)
    console.log(`${mode}: median ${at(0.5)} ms, p99 ${at(0.99)} ms`)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
