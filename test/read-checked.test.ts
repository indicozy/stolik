// A file is read for sending through one descriptor (adapters/platform/read-checked.ts, send.ts readCheckedFile): what
// is checked is what is read. Real files in the test's temp folder.
import { ISOLATED_ROOT } from './helpers/isolate.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readChecked, type ReadIo } from '../src/adapters/platform/read-checked.ts'
import type { CheckedFacts } from '../src/ports.ts'
import { FILE_CHANGED, FileRefused, readCheckedFile } from '../src/router/send.ts'
import { harness } from './helpers/fakes.ts'

const root = realpathSync(mkdtempSync(join(ISOLATED_ROOT, 'read-checked-')))
let n = 0
// A new folder with a file `out.txt` in it and a file that must not be sent beside it.
function place(): { dir: string; file: string; secret: string } {
  const dir = join(root, `case-${n++}`)
  mkdirSync(join(dir, 'proj'), { recursive: true })
  mkdirSync(join(dir, 'other'))
  writeFileSync(join(dir, 'proj', 'out.txt'), 'the answer')
  writeFileSync(join(dir, 'other', 'out.txt'), 'the secret')
  return { dir, file: join(dir, 'proj', 'out.txt'), secret: join(dir, 'other', 'out.txt') }
}

// The file calls, with a count of the descriptors that are open.
function counting(): { io: ReadIo; open: () => number; opened: () => number } {
  let open = 0
  let opened = 0
  const io: ReadIo = {
    openSync: ((...a: Parameters<typeof openSync>) => {
      const fd = openSync(...a)
      open++
      opened++
      return fd
    }) as typeof openSync,
    fstatSync, realpathSync: (p) => realpathSync(p), statSync, readSync, readlinkSync: (p) => readlinkSync(p),
    closeSync: (fd) => {
      closeSync(fd)
      open--
    },
  }
  return { io, open: () => open, opened: () => opened }
}

const yes = (): null => null
const text = (r: ReturnType<typeof readChecked>): string => (r.ok ? Buffer.from(r.data).toString() : `refused: ${r.why}`)

// A router on the fake ports whose file reads are the real ones.
function realFiles() {
  const h = harness()
  h.platform.readChecked = (path, max, allow) => readChecked(path, max, allow)
  const refused = (path: string): string => {
    try {
      readCheckedFile(h.router, null, path)
      return 'sent'
    } catch (e) {
      assert.ok(e instanceof FileRefused, String(e))
      return e.message
    }
  }
  return { h, refused }
}

test('a plain file: its bytes, read once, with the facts of the opened file', () => {
  const { file } = place()
  const c = counting()
  let seen: CheckedFacts | null = null
  const r = readChecked(file, 1000, (f) => {
    seen = f
    return null
  }, c.io)
  assert.equal(text(r), 'the answer')
  assert.deepEqual(seen, { isFile: true, size: 10, real: file, same: true })
  assert.deepEqual([c.opened(), c.open()], [1, 0], 'opened once and closed')
  const { h } = realFiles()
  assert.deepEqual(readCheckedFile(h.router, null, file), { data: Buffer.from('the answer'), name: 'out.txt' })
})

test('the file swapped for a link: the link is not followed, and nothing is read', () => {
  const { file, secret } = place()
  renameSync(file, `${file}.gone`)
  symlinkSync(secret, file)
  const c = counting()
  assert.equal(text(readChecked(file, 1000, yes, c.io)), 'refused: link')
  assert.equal(c.open(), 0)
  const { h, refused } = realFiles()
  assert.equal(refused(file), FILE_CHANGED)
  assert.deepEqual(h.audit.events.map((e) => e.reason), [FILE_CHANGED])
})

test('a parent folder swapped for a link: the path opens another file, and it is refused', () => {
  const { dir, file } = place()
  renameSync(join(dir, 'proj'), join(dir, 'proj.gone'))
  symlinkSync(join(dir, 'other'), join(dir, 'proj'))
  let seen: CheckedFacts | null = null
  readChecked(file, 1000, (f) => {
    seen = f
    return 'no'
  })
  assert.deepEqual(seen, { isFile: true, size: 10, real: join(dir, 'other', 'out.txt'), same: true }, 'the rules see where the path leads now')
  const { refused } = realFiles()
  assert.equal(refused(file), FILE_CHANGED)
})

test('the path swapped after the open: the bytes are those of the file that was checked', () => {
  const { file, secret } = place()
  const r = readChecked(file, 1000, () => {
    // The rules have passed; now the path is made to lead to the other file.
    renameSync(file, `${file}.gone`)
    symlinkSync(secret, file)
    return null
  })
  assert.equal(text(r), 'the answer')
})

test('a named pipe is refused and the read does not hang', () => {
  const { dir } = place()
  const pipe = join(dir, 'proj', 'pipe')
  execFileSync('mkfifo', [pipe])
  const c = counting()
  assert.equal(text(readChecked(pipe, 1000, yes, c.io)), 'refused: not-regular')
  assert.equal(c.open(), 0)
  const { refused } = realFiles()
  assert.equal(refused(pipe), 'refused: not a regular file')
})

test('a file that grows past the limit while it is read is refused, and no more than the limit is taken', () => {
  const { file } = place()
  const c = counting()
  let read = 0
  const io: ReadIo = {
    ...c.io,
    readSync: ((...a: Parameters<typeof readSync>) => {
      const got = readSync(...a)
      read += got
      return got
    }) as typeof readSync,
  }
  // The size passes the rules (10 bytes, limit 16); then the file grows.
  const r = readChecked(file, 16, () => {
    appendFileSync(file, 'x'.repeat(100))
    return null
  }, io)
  assert.equal(text(r), 'refused: grew')
  assert.ok(read <= 17, `read ${read} bytes`)
  assert.equal(c.open(), 0)
})

test('a file over the limit, a folder and a missing file are refused with the words of a reply', () => {
  const { dir, file } = place()
  const { h, refused } = realFiles()
  assert.equal(refused(join(dir, 'proj')), 'refused: not a regular file')
  assert.equal(refused(join(dir, 'proj', 'none.txt')), 'refused: file not found')
  writeFileSync(file, Buffer.alloc(h.chat.capabilities.files.maxUploadBytes + 1))
  assert.match(refused(file), /^refused: larger than \d+ MB/)
})

test('the descriptor is closed after a refusal by the rules and after a failed read', () => {
  const { file } = place()
  const c = counting()
  assert.equal(text(readChecked(file, 1000, () => 'no', c.io)), 'refused: refused')
  assert.equal(c.open(), 0)
  const broken: ReadIo = { ...c.io, readSync: (() => {
    throw new Error('read failed')
  }) as typeof readSync }
  assert.equal(text(readChecked(file, 1000, yes, broken)), 'refused: error')
  assert.equal(text(readChecked(file, 1000, () => {
    throw new Error('rules failed')
  }, c.io)), 'refused: error')
  assert.deepEqual([c.opened(), c.open()], [3, 0])
})

// A parent folder that flips: a link to the other folder when the file is opened, the real folder again when the path
// is walked a second and a third time. The walks after the open are answered as if the folder had never been a link.
function flipping(): { file: string; other: string; io: ReadIo } {
  const { dir, file } = place()
  renameSync(join(dir, 'proj'), join(dir, 'proj.real'))
  symlinkSync(join(dir, 'other'), join(dir, 'proj'))
  const c = counting()
  const io: ReadIo = {
    ...c.io,
    realpathSync: () => file,
    statSync: ((_p: string, o: { bigint: true }) => statSync(join(dir, 'other', 'out.txt'), o)) as typeof statSync,
  }
  return { file, other: join(dir, 'other', 'out.txt'), io }
}

test('Linux: the real path is the one of the descriptor, so a parent folder that flips between the open and the later walks is refused', () => {
  const { file, other, io } = flipping()
  let seen: CheckedFacts | null = null
  const linux = readChecked(file, 1000, (f) => {
    seen = f
    return f.real === file ? null : 'not the file'
  }, io, 'linux')
  assert.equal(text(linux), 'refused: refused')
  assert.equal((seen as CheckedFacts | null)?.real, other, 'the kernel names the file that was really opened')
  // The check of the other systems walks the path again and is fooled by the same flip: the race its comment names.
  assert.equal(text(readChecked(file, 1000, (f) => (f.real === file && f.same ? null : 'not the file'), io, 'darwin')), 'the secret')
})

test('Linux: when the descriptor cannot be named the file is refused, with no second way', () => {
  const { file } = place()
  const c = counting()
  const io: ReadIo = { ...c.io, readlinkSync: () => {
    throw new Error('no /proc')
  } }
  assert.equal(text(readChecked(file, 1000, yes, io, 'linux')), 'refused: error')
  assert.equal(c.open(), 0)
})

test('on this machine: a real file is read, a really swapped parent folder is refused, and so is a file deleted after the open', { skip: process.platform !== 'linux' }, () => {
  const a = place()
  const { refused, h } = realFiles()
  assert.equal(Buffer.from(readCheckedFile(h.router, null, a.file).data).toString(), 'the answer')
  renameSync(join(a.dir, 'proj'), join(a.dir, 'proj.gone'))
  symlinkSync(join(a.dir, 'other'), join(a.dir, 'proj'))
  assert.equal(refused(a.file), FILE_CHANGED)

  const b = place()
  const c = counting()
  let seen: CheckedFacts | null = null
  // The file is deleted right after the open: the descriptor still reads it, and its name says that it is gone.
  const io: ReadIo = { ...c.io, fstatSync: ((...args: Parameters<typeof fstatSync>) => {
    const st = fstatSync(...args)
    unlinkSync(b.file)
    return st
  }) as typeof fstatSync }
  h.platform.readChecked = (path, max, allow) => readChecked(path, max, (f) => {
    seen = f
    return allow(f)
  }, io)
  assert.equal(refused(b.file), FILE_CHANGED)
  assert.equal((seen as CheckedFacts | null)?.real, `${b.file} (deleted)`)
  assert.equal(c.open(), 0)
})
