#!/usr/bin/env node
// Prints the project MCP servers that have no approval decision yet, for bin/tg-claude.
// Claude Code asks before it loads each undecided project server, and nobody may sit at the desk to answer,
// so the launcher switches those servers off for the session (through --settings).
// Output: one line {"disabledMcpjsonServers":[...]} with the sorted names, or nothing when none are left.
// Exits 0 in both cases. An unexpected error exits non-zero, and the launcher then starts the session strict.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

// Reads a JSON file. A missing or invalid file gives undefined, which counts as empty.
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function strings(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
}

const cwd = process.cwd()
const configDir = process.env.CLAUDE_CONFIG_DIR
const claudeJsonFile = configDir ? join(configDir, '.claude.json') : join(homedir(), '.claude.json')
const userSettingsFile = configDir ? join(configDir, 'settings.json') : join(homedir(), '.claude', 'settings.json')

// Server names from .mcp.json in the folder and every parent folder.
const names = new Set()
let dir = cwd
for (;;) {
  const cfg = readJson(join(dir, '.mcp.json'))
  if (isObject(cfg) && isObject(cfg.mcpServers)) {
    for (const name of Object.keys(cfg.mcpServers)) names.add(name)
  }
  const parent = dirname(dir)
  if (parent === dir) break
  dir = parent
}

// The four places that can decide. The Claude JSON file keeps the per-project entry under projects[cwd].
const claudeJson = readJson(claudeJsonFile)
const projectEntry = isObject(claudeJson) && isObject(claudeJson.projects) ? claudeJson.projects[cwd] : undefined
const sources = [
  projectEntry,
  readJson(userSettingsFile),
  readJson(join(cwd, '.claude', 'settings.json')),
  readJson(join(cwd, '.claude', 'settings.local.json')),
].filter(isObject)

// enableAllProjectMcpServers in any source decides every server.
if (sources.some((s) => s.enableAllProjectMcpServers === true)) process.exit(0)

const decided = new Set()
for (const s of sources) {
  for (const name of strings(s.enabledMcpjsonServers)) decided.add(name)
  for (const name of strings(s.disabledMcpjsonServers)) decided.add(name)
}

const undecided = [...names].filter((n) => !decided.has(n)).sort()
if (undecided.length > 0) {
  process.stdout.write(JSON.stringify({ disabledMcpjsonServers: undecided }) + '\n')
}
