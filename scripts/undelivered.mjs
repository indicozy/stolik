#!/usr/bin/env node
// Lists the inbound messages that have no final outcome, or ended as failed or dropped, in the router's structured log
// (router.jsonl, rotated files included). Usage: node scripts/undelivered.mjs [--since 24h]
// Prints one line per message: time, message id, trace, session and reason. It prints no message text.
// Exit 0 when there are none, 1 when there are some, 2 on a usage error.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const KEEP = 5
const UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function usage(msg) {
  process.stderr.write(`${msg}\nusage: node scripts/undelivered.mjs [--since 24h]\n`)
  process.exit(2)
}

function parseArgs(argv) {
  let since = '24h'
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--since') {
      since = argv[++i] ?? usage('--since needs a duration, such as 24h')
    } else {
      usage(`unknown argument: ${argv[i]}`)
    }
  }
  const m = /^(\d+)([smhd])$/.exec(since)
  if (!m) usage(`bad duration: ${since} (use a number and s, m, h or d)`)
  return Date.now() - Number(m[1]) * UNITS[m[2]]
}

// The router's state folder: $XDG_STATE_HOME/stolik (default ~/.local/state/stolik), as the router writes it.
function routerLogFiles() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state')
  const path = join(base, 'stolik', 'logs', 'router.jsonl')
  const out = []
  for (let i = KEEP; i >= 1; i--) if (existsSync(`${path}.${i}`)) out.push(`${path}.${i}`)
  if (existsSync(path)) out.push(path)
  return out
}

function readRecords(files) {
  const records = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // A line that does not parse is skipped.
      }
    }
  }
  return records
}

const since = parseArgs(process.argv.slice(2))
const records = readRecords(routerLogFiles())

// Per trace: the arrival of the message (its first line, "inbound ..."), and its outcome lines in order.
const flows = new Map()
const flowOf = (trace) => {
  if (!flows.has(trace)) flows.set(trace, { arrival: null, outcomes: [] })
  return flows.get(trace)
}
for (const r of records) {
  const at = Date.parse(r.ts)
  if (!Number.isFinite(at) || at < since || typeof r.trace !== 'string') continue
  if (r.msg === 'inbound_outcome') flowOf(r.trace).outcomes.push(r)
  else if (typeof r.msg === 'string' && r.msg.startsWith('inbound ') && typeof r.message_id === 'string') {
    const f = flowOf(r.trace)
    if (f.arrival === null) f.arrival = r
  }
}

const rows = []
for (const [trace, f] of flows) {
  if (f.arrival === null && f.outcomes.length === 0) continue
  const last = f.outcomes.at(-1)
  const final = last !== undefined && last.outcome !== 'queued' && last.outcome !== undefined
  if (final && last.outcome !== 'failed' && last.outcome !== 'dropped') continue
  const messageId = f.arrival?.message_id ?? last?.message_id ?? '-'
  const session = last?.session ?? '-'
  const reason = last === undefined ? 'no outcome' : last.outcome === 'queued' ? `queued, not delivered${last.reason ? ` (${last.reason})` : ''}` : `${last.outcome}${last.reason ? `: ${last.reason}` : ''}`
  const time = (f.arrival ?? last).ts
  rows.push({ time, messageId, trace, session, reason })
}

rows.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
for (const r of rows) process.stdout.write(`${r.time} ${r.messageId} ${r.trace} ${r.session} ${r.reason}\n`)
process.exit(rows.length === 0 ? 0 : 1)
