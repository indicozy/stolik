// Builds the router into an output folder (default dist): the TypeScript build, the addon manifests, and build-id.
// Usage: node scripts/build.mjs [outDir]
// build-id is one line: the git short hash ("nogit" outside git), "-dirty" when tracked files differ from HEAD, and
// the build time (ISO). The router reads it from its own folder when it starts (`stolik update` compares it).
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ADDONS = ['modes', 'notes', 'ml-worker', 'voice', 'voice-cleanup', 'digest', 'router', 'usage-watch', 'cost-guard', 'workers', 'remind']

function git(args) {
  try {
    return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

export function buildId(now = new Date()) {
  const hash = git(['rev-parse', '--short', 'HEAD'])?.trim() || 'nogit'
  const dirty = (git(['status', '--porcelain', '--untracked-files=no']) ?? '').trim() !== ''
  return `${hash}${dirty ? '-dirty' : ''} ${now.toISOString()}`
}

function run(file, args) {
  const r = spawnSync(file, args, { cwd: ROOT, stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

// Runs only when executed directly (not when imported).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(ROOT, process.argv[2] ?? 'dist')
  run(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', ROOT, '--outDir', out])
  for (const a of ADDONS) {
    mkdirSync(join(out, 'addons', a), { recursive: true })
    copyFileSync(join(ROOT, 'src', 'addons', a, 'stolik-addon.json'), join(out, 'addons', a, 'stolik-addon.json'))
  }
  copyFileSync(join(ROOT, 'src', 'addons', 'usage-watch', 'check.py'), join(out, 'addons', 'usage-watch', 'check.py'))
  // The stolik command is a link to this file (package.json bin), so it must be executable in every new folder.
  chmodSync(join(out, 'cli', 'stolik.js'), 0o755)
  writeFileSync(join(out, 'build-id'), buildId() + '\n')
}
