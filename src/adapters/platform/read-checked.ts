// Reads a file for sending, through one descriptor: what is checked is what is read. The path is opened once, without
// following a link in its last part and without waiting on a pipe. The caller's rules see the facts of the descriptor,
// the realpath of the path, and whether that realpath still is the file that was opened. The bytes come from the
// descriptor, so a path that is swapped after this point changes nothing of what goes out.
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import type { CheckedFacts, CheckedRead } from '../../ports.ts'

// The file calls used, so a test can count the descriptors that are opened and closed.
export type ReadIo = {
  openSync: typeof openSync
  fstatSync: typeof fstatSync
  realpathSync: (path: string) => string
  statSync: typeof statSync
  readSync: typeof readSync
  closeSync: typeof closeSync
}
const NODE_IO: ReadIo = { openSync, fstatSync, realpathSync: (p) => realpathSync(p), statSync, readSync, closeSync }

const STEP = 1024 * 1024

export function readChecked(path: string, maxBytes: number, allow: (f: CheckedFacts) => string | null, io: ReadIo = NODE_IO): CheckedRead {
  let fd: number
  try {
    fd = io.openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, why: 'not-found', reason: 'file not found' }
    if (code === 'ELOOP') return { ok: false, why: 'link', reason: 'the path is a link' }
    return { ok: false, why: 'error', reason: e instanceof Error ? e.message : String(e) }
  }
  try {
    const st = io.fstatSync(fd, { bigint: true })
    let real: string | null = null
    let same = false
    try {
      real = io.realpathSync(path)
      const at = io.statSync(real, { bigint: true })
      same = at.dev === st.dev && at.ino === st.ino
    } catch {
      // The path leads nowhere now: `real` stays null or `same` stays false, and the caller's rules refuse it.
    }
    const facts: CheckedFacts = { isFile: st.isFile(), size: Number(st.size), real, same }
    const refusal = allow(facts)
    if (refusal !== null) return { ok: false, why: 'refused', reason: refusal }
    if (!facts.isFile) return { ok: false, why: 'not-regular', reason: 'not a regular file' }
    // The file may grow while it is read: never more than the limit is taken, and one byte over it is a refusal.
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(STEP, maxBytes + 1 - total))
      const n = io.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      chunks.push(buf.subarray(0, n))
      total += n
      if (total > maxBytes) return { ok: false, why: 'grew', reason: 'the file grew over the limit' }
    }
    return { ok: true, data: Buffer.concat(chunks, total) }
  } catch (e) {
    return { ok: false, why: 'error', reason: e instanceof Error ? e.message : String(e) }
  } finally {
    io.closeSync(fd)
  }
}
