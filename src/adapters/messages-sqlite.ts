// The message store (`messages.db` in the state folder), via node:sqlite like stolik.db. The inbox is here; the outbox and
// the buttons have their tables already, their methods come with their own change. Each write is one transaction. The
// state rules are not here: the `next` the caller passes decides the state that follows a change (brain/inbox.ts).
// A file this build cannot use is moved aside with a notice, and an empty one starts: the store never refuses to open.
import { randomInt } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { ChatId, MessageId, SendTarget, ThreadId } from '../brain/chat-types.ts'
import type { NotifyLevel } from '../brain/notify-level.ts'
import { CHAT_ID_ALPHABET } from '../brain/sessions.ts'
import type {
  ButtonKind, ButtonRow, ButtonState, InboxChange, InboxEvent, InboxKind, InboxNext, InboxPatch, InboxRow, InboxState, InboxStep,
  IntakeItem, IntakeVerdict, MessagesStore, NewButton, NewOutbox, OutboxPart, OutboxRow, OutboxSource, OutboxState, PartState,
  SessionRef, WaitEnd, WaitReason, WaitRecord,
} from '../brain/messages-types.ts'

export const MESSAGES_FILE = 'messages.db'

// The schema this build writes. Schema 2 added `mark` to outbox_parts: a nullable column, so a build of schema 1 reads
// and writes such a file as before.
const SCHEMA_VERSION = 2
// The min_reader this build writes into a new file, and the highest one it opens. A file whose min_reader is above it is
// set aside. It stays 1 while every change is one an older build can ignore.
const MIN_READER = 1
// A part's mark differs from the marks of all parts written in this time.
export const MARK_KEEP_MS = 7 * 24 * 60 * 60_000
// How long the turn number of a session is kept after its last new turn (outbox_turns).
const TURN_KEEP_MS = 30 * 24 * 60 * 60_000
// Tries for a mark that no recent part has. After them the clash is taken: an id seen twice is better than no row.
const MARK_TRIES = 40

function randomMark(): string {
  return Array.from({ length: 3 }, () => CHAT_ID_ALPHABET[randomInt(CHAT_ID_ALPHABET.length)]).join('')
}

// SQLite primary result codes: corrupt, and not a database.
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

// A send of the same answer within this many ms after it ended is joined, not sent again.
const JOIN_WINDOW_MS = 120_000

export class StateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StateError'
  }
}

export type MessagesOptions = {
  next: InboxNext
  redact?: (s: string) => string
  readOnly?: boolean
  now?: () => number
  // Makes one candidate for a part's mark (tests pass their own). Default: three random symbols of the chat id alphabet.
  mark?: () => string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  schema_version INTEGER NOT NULL,
  min_reader     INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  last_alive_at  INTEGER NOT NULL,
  last_stop      TEXT
);
CREATE TABLE IF NOT EXISTS inbox (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  intake_key    TEXT    NOT NULL UNIQUE,
  platform      TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('message','edit','press')),
  conv_key      TEXT    NOT NULL,
  chat_id       TEXT    NOT NULL,
  thread_id     TEXT,
  message_id    TEXT,
  album_key     TEXT,
  merged_into   INTEGER REFERENCES inbox(id) ON DELETE SET NULL,
  edit_of       INTEGER REFERENCES inbox(id) ON DELETE SET NULL,
  payload       TEXT    NOT NULL,
  state         TEXT    NOT NULL CHECK (state IN
                  ('received','prepared','routed','waiting','handed','read','answered',
                   'refused','expired','dropped','done','merged')),
  reason        TEXT,
  step          TEXT,
  step_at       INTEGER,
  target        TEXT,
  spawn_token   TEXT,
  prepared      TEXT,
  files         TEXT,
  transcript_raw TEXT,
  is_repeat     INTEGER NOT NULL DEFAULT 0,
  late_ok       INTEGER NOT NULL DEFAULT 0,
  asked_at      INTEGER,
  notice_id     TEXT,
  outcome       TEXT,
  trace         TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  received_at   INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  settled_at    INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_open    ON inbox (conv_key, id)        WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS inbox_settled ON inbox (settled_at)          WHERE settled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_message ON inbox (chat_id, message_id);
CREATE INDEX IF NOT EXISTS inbox_spawn   ON inbox (spawn_token)         WHERE spawn_token IS NOT NULL AND settled_at IS NULL;
CREATE INDEX IF NOT EXISTS inbox_album   ON inbox (album_key)           WHERE album_key IS NOT NULL AND settled_at IS NULL;
CREATE TABLE IF NOT EXISTS waits (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_id  INTEGER NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
  reason    TEXT    NOT NULL CHECK (reason IN
              ('starting','not-connected','needs-choice','held','quota','locked','rate-limit',
               'transcription-failed','download-failed','start-failed','backend-down','stale','interrupted')),
  detail    TEXT,
  since     INTEGER NOT NULL,
  ended_at  INTEGER,
  ended_by  TEXT
);
CREATE INDEX IF NOT EXISTS waits_open ON waits (inbox_id) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  idem_key    TEXT    NOT NULL,
  body_key    TEXT    NOT NULL,
  source      TEXT    NOT NULL,
  klass       TEXT    NOT NULL CHECK (klass IN ('answer','notice')),
  session     TEXT,
  turn        INTEGER,
  inbox_id    INTEGER,
  target      TEXT    NOT NULL,
  reply_to    TEXT,
  format      TEXT,
  level       TEXT,
  buttons     INTEGER REFERENCES buttons(id) ON DELETE SET NULL,
  state       TEXT    NOT NULL CHECK (state IN ('pending','sending','sent','failed','dropped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER,
  last_error  TEXT,
  created_at  INTEGER NOT NULL,
  settled_at  INTEGER,
  writer      TEXT,
  kind        TEXT
);
CREATE INDEX IF NOT EXISTS outbox_open    ON outbox (next_try_at)           WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS outbox_dedup   ON outbox (idem_key, created_at);
CREATE INDEX IF NOT EXISTS outbox_settled ON outbox (settled_at)            WHERE settled_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS outbox_parts (
  outbox_id   INTEGER NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('text','file','photo')),
  body        TEXT,
  path        TEXT,
  optional    INTEGER NOT NULL DEFAULT 0,
  state       TEXT    NOT NULL CHECK (state IN ('pending','sending','sent','unknown','failed','skipped')),
  message_id  TEXT,
  started_at  INTEGER,
  sent_at     INTEGER,
  error       TEXT,
  may_repeat  INTEGER NOT NULL DEFAULT 0,
  mark        TEXT,
  PRIMARY KEY (outbox_id, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS outbox_parts_message ON outbox_parts (message_id) WHERE message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS outbox_turns (
  session_key TEXT    PRIMARY KEY,
  turn        INTEGER NOT NULL,
  at          INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS buttons (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL,
  ref         TEXT    NOT NULL,
  message_id  TEXT,
  dm          INTEGER NOT NULL DEFAULT 0,
  inbox_id    INTEGER REFERENCES inbox(id)  ON DELETE SET NULL,
  outbox_id   INTEGER REFERENCES outbox(id) ON DELETE SET NULL,
  payload     TEXT    NOT NULL,
  state       TEXT    NOT NULL CHECK (state IN ('live','claimed','done','expired','void')),
  claimed_by  TEXT,
  press_key   TEXT,
  result      TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  settled_at  INTEGER,
  UNIQUE (kind, ref)
);
CREATE INDEX IF NOT EXISTS buttons_live    ON buttons (expires_at) WHERE state = 'live';
CREATE INDEX IF NOT EXISTS buttons_message ON buttons (message_id);
`

type NodeSqlite = { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => DatabaseSync }
let sqliteModule: NodeSqlite | null = null

// Loads node:sqlite without its experimental-feature warning (the same as the stolik.db adapter does).
function loadSqlite(): NodeSqlite {
  if (sqliteModule) return sqliteModule
  const emit = process.emitWarning
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === 'string' ? warning : warning.message
    if (/SQLite is an experimental feature/.test(text)) return
    return (emit as (...a: unknown[]) => void)(warning, ...rest)
  }) as typeof process.emitWarning
  try {
    sqliteModule = createRequire(import.meta.url)('node:sqlite') as NodeSqlite
  } finally {
    process.emitWarning = emit
  }
  return sqliteModule
}

type Rec = Record<string, SQLOutputValue>

// Every string inside a value passes `f`; the shape stays. Redacting the JSON text itself could eat its quotes.
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === 'string') return f(v)
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f))
  if (typeof v === 'object' && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]))
  return v
}

// Who ended a wait, from the event that moved the row on.
function endedBy(e: InboxEvent): WaitEnd {
  if (e.t === 'send-now' || e.t === 'drop' || e.t === 'routed') return 'owner'
  if (e.t === 'expire') return 'timeout'
  return e.t === 'restart' ? 'restart' : 'event'
}

const nullable = (v: SQLOutputValue): string | null => (v === null ? null : String(v))
const nullableNum = (v: SQLOutputValue): number | null => (v === null ? null : Number(v))
const json = <T>(v: SQLOutputValue): T | null => (v === null ? null : (JSON.parse(String(v)) as T))

function toRow(r: Rec): InboxRow {
  return {
    id: Number(r.id),
    intakeKey: String(r.intake_key),
    platform: String(r.platform),
    kind: String(r.kind) as InboxKind,
    convKey: String(r.conv_key),
    chatId: String(r.chat_id) as ChatId,
    threadId: nullable(r.thread_id) as ThreadId | null,
    messageId: nullable(r.message_id) as MessageId | null,
    albumKey: nullable(r.album_key),
    mergedInto: nullableNum(r.merged_into),
    editOf: nullableNum(r.edit_of),
    payload: JSON.parse(String(r.payload)) as InboxRow['payload'],
    state: String(r.state) as InboxState,
    reason: nullable(r.reason) as WaitReason | null,
    step: nullable(r.step),
    stepAt: nullableNum(r.step_at),
    target: json<InboxRow['target']>(r.target),
    spawnToken: nullable(r.spawn_token),
    prepared: json<InboxRow['prepared']>(r.prepared),
    files: json<InboxRow['files']>(r.files) ?? [],
    transcriptRaw: nullable(r.transcript_raw),
    isRepeat: Number(r.is_repeat) === 1,
    lateOk: Number(r.late_ok) === 1,
    askedAt: nullableNum(r.asked_at),
    noticeId: nullable(r.notice_id) as MessageId | null,
    outcome: nullable(r.outcome),
    trace: nullable(r.trace),
    attempts: Number(r.attempts),
    receivedAt: Number(r.received_at),
    updatedAt: Number(r.updated_at),
    settledAt: nullableNum(r.settled_at),
  }
}

function toOutboxPart(r: Rec): OutboxPart {
  return {
    seq: Number(r.seq),
    kind: String(r.kind) as OutboxPart['kind'],
    body: nullable(r.body),
    path: nullable(r.path),
    optional: Number(r.optional) === 1,
    state: String(r.state) as PartState,
    messageId: nullable(r.message_id) as MessageId | null,
    startedAt: nullableNum(r.started_at),
    sentAt: nullableNum(r.sent_at),
    error: nullable(r.error),
    mayRepeat: Number(r.may_repeat) === 1,
    // A read-only look at a file of schema 1 has no such column.
    mark: r.mark === undefined ? null : nullable(r.mark),
  }
}

function toOutbox(r: Rec, parts: OutboxPart[]): OutboxRow {
  return {
    id: Number(r.id),
    idemKey: String(r.idem_key),
    bodyKey: String(r.body_key),
    source: String(r.source) as OutboxSource,
    klass: String(r.klass) as OutboxRow['klass'],
    session: json<SessionRef>(r.session),
    turn: nullableNum(r.turn),
    inboxId: nullableNum(r.inbox_id),
    target: json<SendTarget>(r.target) ?? {},
    replyTo: nullable(r.reply_to) as MessageId | null,
    format: nullable(r.format) as 'markdown' | null,
    level: (nullable(r.level) ?? 'default') as NotifyLevel,
    buttons: nullableNum(r.buttons),
    state: String(r.state) as OutboxState,
    attempts: Number(r.attempts),
    nextTryAt: nullableNum(r.next_try_at),
    lastError: nullable(r.last_error),
    createdAt: Number(r.created_at),
    settledAt: nullableNum(r.settled_at),
    // A read-only look at a file of schema 1 has neither column.
    writer: (r.writer === undefined ? null : nullable(r.writer)) as OutboxRow['writer'],
    kind: (r.kind === undefined ? null : nullable(r.kind)) as OutboxRow['kind'],
    parts,
  }
}

function toButton(r: Rec): ButtonRow {
  return {
    id: Number(r.id),
    kind: String(r.kind) as ButtonKind,
    ref: String(r.ref),
    messageId: nullable(r.message_id) as MessageId | null,
    dm: Number(r.dm) === 1,
    inboxId: nullableNum(r.inbox_id),
    outboxId: nullableNum(r.outbox_id),
    payload: json<unknown>(r.payload),
    expiresAt: Number(r.expires_at),
    state: String(r.state) as ButtonState,
    claimedBy: nullable(r.claimed_by),
    pressKey: nullable(r.press_key),
    result: nullable(r.result),
    createdAt: Number(r.created_at),
    settledAt: nullableNum(r.settled_at),
  }
}

function toWait(r: Rec): WaitRecord {
  return {
    id: Number(r.id),
    inboxId: Number(r.inbox_id),
    reason: String(r.reason) as WaitReason,
    detail: nullable(r.detail),
    since: Number(r.since),
    endedAt: nullableNum(r.ended_at),
    endedBy: nullable(r.ended_by) as WaitEnd | null,
  }
}

// A file that holds damage: SQLite reports it as corrupt or not a database, or it fails quick_check.
function isDamage(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null | undefined)?.errcode
  if (typeof code === 'number' && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(code & 0xff)) return true
  return e instanceof Error && /not a database|malformed|failed quick_check/.test(e.message)
}

type Problem = { kind: 'damaged' | 'newer'; text: string; openRows: number | null }

// What keeps this build from using an open file: a failed quick_check, or a min_reader above this schema.
function inspect(db: DatabaseSync): Problem | null {
  const report = db.prepare('PRAGMA quick_check').all().map((r) => String(Object.values(r)[0]))
  if (report.length !== 1 || report[0] !== 'ok') {
    return { kind: 'damaged', text: `failed quick_check: ${report.join('; ')}`, openRows: null }
  }
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
  if (!table) return null
  const meta = db.prepare('SELECT min_reader FROM meta').get()
  const minReader = Number(meta?.min_reader ?? 0)
  if (minReader <= MIN_READER) return null
  let openRows: number | null = null
  try {
    openRows = Number(db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE settled_at IS NULL').get()?.n ?? 0)
  } catch {
    openRows = null
  }
  return { kind: 'newer', text: `needs schema ${minReader}`, openRows }
}

class Messages implements MessagesStore {
  readonly notices: string[] = []
  private readonly db: DatabaseSync
  private readonly next: InboxNext
  private readonly redact: (s: string) => string
  private readonly now: () => number
  private readonly makeMark: () => string
  private readonly readOnly: boolean
  private readonly file: string | null
  // Open write transactions on this connection. A write inside another one joins it and does not begin its own.
  private depth = 0

  constructor(stateDir: string, opts: MessagesOptions) {
    this.next = opts.next
    this.redact = opts.redact ?? ((s) => s)
    this.now = opts.now ?? Date.now
    this.makeMark = opts.mark ?? randomMark
    this.readOnly = opts.readOnly === true
    this.file = stateDir === ':memory:' ? null : join(stateDir, MESSAGES_FILE)
    this.db = this.file === null ? this.init(new (loadSqlite().DatabaseSync)(':memory:'), true, false) : this.openFile(stateDir)
  }

  // Opens the file in the folder. A file this build cannot use is set aside, with a notice, and a new one starts; a
  // read-only open leaves it alone and reads an empty store instead.
  private openFile(dir: string): DatabaseSync {
    const path = this.file as string
    const Db = loadSqlite().DatabaseSync
    if (!this.readOnly) ensurePrivateDir(dir)
    if (!existsSync(path)) {
      if (this.readOnly) return this.init(new Db(':memory:'), true, false)
      createPrivateFile(path)
      return this.init(new Db(path), true, true)
    }
    let problem: Problem | null = null
    let db: DatabaseSync | null = null
    try {
      db = new Db(path, { readOnly: this.readOnly })
      db.exec('PRAGMA busy_timeout = 5000')
      problem = inspect(db)
    } catch (e) {
      if (!isDamage(e)) {
        db?.close()
        throw e
      }
      problem = { kind: 'damaged', text: (e as Error).message, openRows: null }
    }
    if (problem === null && db) return this.init(db, !this.readOnly, !this.readOnly)
    db?.close()
    if (problem === null) problem = { kind: 'damaged', text: 'could not be opened', openRows: null }
    if (this.readOnly) {
      this.notices.push(`${MESSAGES_FILE} could not be used by this build (${problem.text}). The read-only view is empty.`)
      return this.init(new Db(':memory:'), true, false)
    }
    const moved = setAside(path, problem.kind, this.now())
    this.notices.push(
      problem.kind === 'newer'
        ? `${MESSAGES_FILE} is from a newer build (${problem.text}). It was moved aside to ${moved} with ${problem.openRows ?? 'an unknown number of'} open row(s), and a new, empty file was started.`
        : `${MESSAGES_FILE} could not be read (${problem.text}). It was moved aside to ${moved} and a new, empty file was started.`,
    )
    createPrivateFile(path)
    return this.init(new Db(path), true, true)
  }

  // Sets the connection up. `create` writes the schema and the meta row; `wal` sets the journal mode (a file only).
  private init(db: DatabaseSync, create: boolean, wal: boolean): DatabaseSync {
    db.exec('PRAGMA busy_timeout = 5000')
    if (wal) db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    db.exec('PRAGMA foreign_keys = ON')
    if (!create) return db
    db.exec(SCHEMA)
    // A file of schema 1 gains the column of schema 2. min_reader is left as it is: the build before can still use the file.
    const columns = db.prepare('PRAGMA table_info(outbox_parts)').all().map((c) => String(c.name))
    if (!columns.includes('mark')) db.exec('ALTER TABLE outbox_parts ADD COLUMN mark TEXT')
    const rowColumns = db.prepare('PRAGMA table_info(outbox)').all().map((c) => String(c.name))
    for (const name of ['writer', 'kind']) if (!rowColumns.includes(name)) db.exec(`ALTER TABLE outbox ADD COLUMN ${name} TEXT`)
    const at = this.now()
    db.prepare(`INSERT INTO meta (schema_version, min_reader, created_at, last_alive_at)
                SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM meta)`).run(SCHEMA_VERSION, MIN_READER, at, at)
    db.prepare('UPDATE meta SET schema_version = ? WHERE schema_version < ?').run(SCHEMA_VERSION, SCHEMA_VERSION)
    db.prepare('UPDATE meta SET last_stop = NULL, last_alive_at = ?').run(at)
    return db
  }

  // One transaction. The meta row takes the time of the write, so the heartbeat follows every write. A write made inside
  // another one (an effect of claim) runs in the outer transaction: the outer write commits or rolls back all of it.
  private write<T>(at: number, body: () => T): T {
    if (this.readOnly) throw new Error(`${MESSAGES_FILE} is open read-only`)
    if (this.depth > 0) return this.nested(body)
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const out = body()
      this.db.prepare('UPDATE meta SET last_alive_at = ?').run(at)
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // No transaction is open (SQLite rolled it back on its own).
      }
      throw e
    } finally {
      this.depth = 0
    }
  }

  // A write inside another one is still all or nothing, also when the outer code catches its error and goes on.
  private nested<T>(body: () => T): T {
    this.db.exec('SAVEPOINT nested')
    try {
      const out = body()
      this.db.exec('RELEASE nested')
      return out
    } catch (e) {
      try {
        this.db.exec('ROLLBACK TO nested; RELEASE nested')
      } catch {
        // SQLite rolled the whole transaction back on its own.
      }
      throw e
    }
  }

  private toJson(v: unknown): string {
    return JSON.stringify(mapStrings(v, this.redact))
  }

  // The session as the outbox keeps it: the six fields that identify it, in a fixed order, so two equal sessions match.
  private sessionJson(s: SessionRef | null): string | null {
    if (s === null) return null
    return JSON.stringify({ agent: s.agent, name: s.name, cwd: s.cwd, backendSessionId: s.backendSessionId, spawnToken: s.spawnToken, key: s.key })
  }

  private one(sql: string, ...args: (string | number | null)[]): InboxRow | null {
    const r = this.db.prepare(sql).get(...args)
    return r ? toRow(r) : null
  }

  private many(sql: string, ...args: (string | number | null)[]): InboxRow[] {
    return this.db.prepare(sql).all(...args).map(toRow)
  }

  private mustGet(id: number): InboxRow {
    const row = this.one('SELECT * FROM inbox WHERE id = ?', id)
    if (!row) throw new Error(`no inbox row ${id}`)
    return row
  }

  intake(item: IntakeItem, now: number): IntakeVerdict {
    const press = item.kind === 'press'
    const chat = item.kind === 'press' ? item.press.chat : item.inbound.chat
    const messageId = item.kind === 'press' ? item.press.message : item.inbound.messageId
    const albumKey = item.kind === 'press' ? null : item.albumKey
    const payload = this.toJson(item.kind === 'press' ? item.press : item.inbound)
    const convKey = `${chat.id}|${chat.thread ?? ''}`
    const platform = chat.id.split(':')[0] ?? ''
    return this.write(now, () => {
      const res = this.db.prepare(`INSERT INTO inbox
          (intake_key, platform, kind, conv_key, chat_id, thread_id, message_id, album_key, payload, state, received_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
          ON CONFLICT(intake_key) DO NOTHING`).run(
        item.intakeKey, platform, press ? 'press' : item.kind, convKey, chat.id, chat.thread, messageId, albumKey, payload, now, now,
      )
      const row = this.db.prepare('SELECT id, settled_at FROM inbox WHERE intake_key = ?').get(item.intakeKey)
      if (!row) throw new Error(`intake row for ${item.intakeKey} is missing`)
      return { fresh: Number(res.changes) === 1, settled: row.settled_at !== null, id: Number(row.id) }
    })
  }

  get(id: number): InboxRow | null {
    return this.one('SELECT * FROM inbox WHERE id = ?', id)
  }

  byMessage(chatId: ChatId, messageId: MessageId): InboxRow | null {
    return this.one("SELECT * FROM inbox WHERE kind = 'message' AND chat_id = ? AND message_id = ? ORDER BY id LIMIT 1", chatId, messageId)
  }

  hasRowIn(messageId: MessageId, fromMs: number, toMs: number): boolean {
    // Only the id is read here, so this is not a full row (toRow would not fit it).
    return this.db.prepare('SELECT id FROM inbox WHERE message_id = ? AND received_at BETWEEN ? AND ? LIMIT 1').get(messageId, fromMs, toMs) !== undefined
  }

  open(): InboxRow[] {
    return this.many('SELECT * FROM inbox WHERE settled_at IS NULL ORDER BY id')
  }

  openFor(convKey: string): InboxRow[] {
    return this.many('SELECT * FROM inbox WHERE settled_at IS NULL AND conv_key = ? ORDER BY id', convKey)
  }

  bySpawnToken(token: string): InboxRow[] {
    return this.many('SELECT * FROM inbox WHERE settled_at IS NULL AND spawn_token = ? ORDER BY id', token)
  }

  apply(id: number, change: InboxChange, now: number): InboxRow {
    return this.write(now, () => {
      this.applyIn(id, change, now)
      return this.mustGet(id)
    })
  }

  patch(id: number, set: InboxPatch, now: number): InboxRow {
    return this.write(now, () => {
      this.mustGet(id)
      this.setColumns(id, set, now)
      return this.mustGet(id)
    })
  }

  // The body of apply, inside a transaction the caller holds.
  private applyIn(id: number, change: InboxChange, now: number): void {
    const row = this.mustGet(id)
    const step: InboxStep = this.next(row, change.event, now)
    if (!step.ok) throw new StateError(step.why)
    const settledAt = step.settled ? (row.settledAt ?? now) : null
    this.db.prepare('UPDATE inbox SET state = ?, reason = ?, settled_at = ?, updated_at = ? WHERE id = ?')
      .run(step.state, step.reason, settledAt, now, id)
    this.setFacts(row, change.event, step, now)
    if (change.set) this.setColumns(id, change.set, now)
    if (step.reason === row.reason) return
    this.closeWait(id, endedBy(change.event), now)
    if (step.reason !== null) {
      this.db.prepare('INSERT INTO waits (inbox_id, reason, detail, since) VALUES (?, ?, ?, ?)')
        .run(id, step.reason, change.detail ?? null, now)
    }
  }

  // The columns an event itself settles, so no caller can forget one. The step marker names a side effect in progress: it
  // stays while the work goes on, for a start in progress, and on an interrupted row (what to run again).
  private setFacts(row: InboxRow, e: InboxEvent, step: Extract<InboxStep, { ok: true }>, now: number): void {
    const put = (col: string, v: string | number | null): void => {
      this.db.prepare(`UPDATE inbox SET ${col} = ? WHERE id = ?`).run(v, row.id)
    }
    const chosen = e.t === 'routed' && row.state === 'waiting'
    if (e.t === 'send-now' || chosen) put('late_ok', 1)
    // A hand-over that was cut off by the end of the router may have arrived.
    if ((e.t === 'handed' && e.repeat) || (e.t === 'restart' && row.step === 'deliver')) put('is_repeat', 1)
    if (e.t === 'routed') put('target', JSON.stringify(e.target))
    if (e.t === 'merge') put('merged_into', e.into)
    if (e.t === 'done') put('outcome', e.outcome)
    if (e.t === 'refuse') put('outcome', e.reason)
    const keepsStep = ['prepared', 'routed', 'restart'].includes(e.t) || step.reason === 'starting' || step.reason === 'interrupted'
    if (row.step !== null && !keepsStep) {
      put('step', null)
      put('step_at', now)
    }
  }

  private setColumns(id: number, set: InboxPatch, now: number): void {
    const cols: Array<[string, string | number | null]> = []
    const put = (col: string, v: string | number | null): void => {
      cols.push([col, v])
    }
    if (set.payload !== undefined) put('payload', this.toJson(set.payload))
    if (set.target !== undefined) put('target', set.target === null ? null : JSON.stringify(set.target))
    if (set.spawnToken !== undefined) put('spawn_token', set.spawnToken)
    if (set.prepared !== undefined) put('prepared', set.prepared === null ? null : this.toJson(set.prepared))
    if (set.files !== undefined) put('files', JSON.stringify(set.files))
    if (set.transcriptRaw !== undefined) put('transcript_raw', set.transcriptRaw === null ? null : this.redact(set.transcriptRaw))
    if (set.askedAt !== undefined) put('asked_at', set.askedAt)
    if (set.noticeId !== undefined) put('notice_id', set.noticeId)
    if (set.outcome !== undefined) put('outcome', set.outcome)
    if (set.trace !== undefined) put('trace', set.trace)
    if (set.attempts !== undefined) put('attempts', set.attempts)
    if (set.editOf !== undefined) put('edit_of', set.editOf)
    if (cols.length === 0) return
    const sql = `UPDATE inbox SET ${cols.map(([c]) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
    this.db.prepare(sql).run(...cols.map(([, v]) => v), now, id)
  }

  private closeWait(id: number, by: WaitEnd, now: number): void {
    this.db.prepare('UPDATE waits SET ended_at = ?, ended_by = ? WHERE inbox_id = ? AND ended_at IS NULL').run(now, by, id)
  }

  setStep(id: number, step: string | null, now: number): void {
    this.write(now, () => {
      const res = this.db.prepare('UPDATE inbox SET step = ?, step_at = ?, updated_at = ? WHERE id = ?')
        .run(step, step === null ? null : now, now, id)
      if (Number(res.changes) !== 1) throw new Error(`no inbox row ${id}`)
    })
  }

  wait(id: number, reason: WaitReason, detail: string | null, now: number): void {
    this.write(now, () => this.applyIn(id, { event: { t: 'wait', reason }, ...(detail === null ? {} : { detail }) }, now))
  }

  endWait(id: number, by: WaitEnd, now: number): void {
    this.write(now, () => this.closeWait(id, by, now))
  }

  waits(id: number): WaitRecord[] {
    return this.db.prepare('SELECT * FROM waits WHERE inbox_id = ? ORDER BY id').all(id).map(toWait)
  }

  due(now: number, olderThanMs: number): InboxRow[] {
    return this.many(`SELECT * FROM inbox
        WHERE state = 'waiting' AND settled_at IS NULL AND asked_at IS NULL AND late_ok = 0 AND received_at <= ?
        ORDER BY id`, now - olderThanMs)
  }

  enqueue(msg: NewOutbox, now: number, opts: { carryFrom?: number } = {}): { id: number; joined: boolean } {
    if (msg.parts.length === 0) throw new Error('an outbox row needs a part')
    const session = this.sessionJson(msg.session)
    return this.write(now, () => {
      const joinable = this.db.prepare(`SELECT id FROM outbox
          WHERE idem_key = ? AND session IS ? AND turn IS ?
            AND (settled_at IS NULL OR (state = 'sent' AND settled_at > ?))
          ORDER BY id DESC LIMIT 1`).get(msg.idemKey, session, msg.turn, now - JOIN_WINDOW_MS)
      if (joinable) return { id: Number(joinable.id), joined: true }
      const res = this.db.prepare(`INSERT INTO outbox
          (idem_key, body_key, source, klass, session, turn, inbox_id, target, reply_to, format, level, buttons, state, attempts, created_at, writer, kind)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`).run(
        msg.idemKey, msg.bodyKey, msg.source, msg.klass, session, msg.turn, msg.inboxId, JSON.stringify(msg.target), msg.replyTo,
        msg.format, msg.level, msg.buttons ?? null, now, msg.writer ?? null, msg.kind ?? null,
      )
      const id = Number(res.lastInsertRowid)
      const part = this.db.prepare(`INSERT INTO outbox_parts (outbox_id, seq, kind, body, path, optional, state, mark)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
      msg.parts.forEach((p, seq) => {
        part.run(id, seq, p.kind, p.body === undefined ? null : this.redact(p.body), p.path ?? null, p.optional ? 1 : 0, this.freshMark(now))
      })
      if (opts.carryFrom !== undefined) this.carry(opts.carryFrom, id, msg.idemKey, now)
      return { id, joined: false }
    })
  }

  partStart(outboxId: number, seq: number, now: number): void {
    this.write(now, () => {
      this.openOutbox(outboxId)
      const state = this.partState(outboxId, seq)
      if (state !== 'pending' && state !== 'unknown') throw new StateError(`part ${seq} of outbox ${outboxId} is ${state}`)
      this.db.prepare("UPDATE outbox_parts SET state = 'sending', started_at = ? WHERE outbox_id = ? AND seq = ?").run(now, outboxId, seq)
      this.db.prepare("UPDATE outbox SET state = 'sending' WHERE id = ?").run(outboxId)
    })
  }

  partDone(outboxId: number, seq: number, messageId: MessageId, now: number): void {
    this.write(now, () => {
      this.openOutbox(outboxId)
      const state = this.partState(outboxId, seq)
      if (state !== 'sending') throw new StateError(`part ${seq} of outbox ${outboxId} is ${state}`)
      this.db.prepare("UPDATE outbox_parts SET state = 'sent', message_id = ?, sent_at = ? WHERE outbox_id = ? AND seq = ?")
        .run(messageId, now, outboxId, seq)
      this.settleIfDone(outboxId, now)
    })
  }

  // A send that is certainly not out is pending again with its error. A send with no result is unknown.
  partFail(outboxId: number, seq: number, error: string, unknown: boolean, now: number): void {
    this.write(now, () => {
      this.openOutbox(outboxId)
      const state = this.partState(outboxId, seq)
      if (state !== 'sending') throw new StateError(`part ${seq} of outbox ${outboxId} is ${state}`)
      const text = this.redact(error)
      this.db.prepare('UPDATE outbox_parts SET state = ?, error = ?, may_repeat = MAX(may_repeat, ?) WHERE outbox_id = ? AND seq = ?')
        .run(unknown ? 'unknown' : 'pending', text, unknown ? 1 : 0, outboxId, seq)
      this.db.prepare("UPDATE outbox SET state = 'pending', last_error = ? WHERE id = ?").run(text, outboxId)
    })
  }

  partSkip(outboxId: number, seq: number, now: number): void {
    this.write(now, () => {
      this.openOutbox(outboxId)
      const state = this.partState(outboxId, seq)
      if (!this.partOptional(outboxId, seq)) throw new StateError(`part ${seq} of outbox ${outboxId} is not optional`)
      if (state !== 'pending' && state !== 'sending') throw new StateError(`part ${seq} of outbox ${outboxId} is ${state}`)
      this.db.prepare("UPDATE outbox_parts SET state = 'skipped' WHERE outbox_id = ? AND seq = ?").run(outboxId, seq)
      this.settleIfDone(outboxId, now)
    })
  }

  outboxRetry(id: number, nextTryAt: number, error: string, now: number): void {
    this.write(now, () => {
      this.openOutbox(id)
      this.db.prepare("UPDATE outbox SET state = 'pending', attempts = attempts + 1, next_try_at = ?, last_error = ? WHERE id = ?")
        .run(nextTryAt, this.redact(error), id)
    })
  }

  outboxSettle(id: number, state: 'sent' | 'failed' | 'dropped', now: number): void {
    this.write(now, () => {
      this.openOutbox(id)
      this.db.prepare('UPDATE outbox SET state = ?, settled_at = ?, next_try_at = NULL WHERE id = ?').run(state, now, id)
    })
  }

  outboxOpen(now: number): OutboxRow[] {
    const rows = this.db.prepare(`SELECT * FROM outbox
        WHERE settled_at IS NULL AND (next_try_at IS NULL OR next_try_at <= ?)
        ORDER BY created_at, id`).all(now)
    return rows.map((r) => this.withParts(r))
  }

  outboxGet(id: number): OutboxRow | null {
    const r = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id)
    return r ? this.withParts(r) : null
  }

  outboxOfTurn(sessionKey: string, turn: number): OutboxRow[] {
    const rows = this.db.prepare("SELECT * FROM outbox WHERE turn = ? AND json_extract(session, '$.key') = ? ORDER BY id").all(turn, sessionKey)
    return rows.map((r) => this.withParts(r))
  }

  outboxLastTurn(sessionKey: string): number {
    const r = this.db.prepare("SELECT MAX(turn) AS n FROM outbox WHERE json_extract(session, '$.key') = ?").get(sessionKey)
    return Number(r?.n ?? 0)
  }

  outboxBodyOf(messageId: MessageId): string | null {
    const r = this.db.prepare("SELECT body FROM outbox_parts WHERE message_id = ? AND kind = 'text' ORDER BY outbox_id DESC LIMIT 1").get(messageId)
    return r && typeof r.body === 'string' ? r.body : null
  }

  outboxTurn(sessionKey: string): number {
    return Number(this.db.prepare('SELECT turn FROM outbox_turns WHERE session_key = ?').get(sessionKey)?.turn ?? 0)
  }

  setOutboxTurn(sessionKey: string, turn: number, now: number): void {
    this.write(now, () => {
      this.db.prepare(`INSERT INTO outbox_turns (session_key, turn, at) VALUES (?, ?, ?)
          ON CONFLICT (session_key) DO UPDATE SET turn = MAX(turn, excluded.turn), at = excluded.at`).run(sessionKey, turn, now)
      // A session that was not heard of for a month is gone.
      this.db.prepare('DELETE FROM outbox_turns WHERE at < ?').run(now - TURN_KEEP_MS)
    })
  }

  outboxAsked(id: number): boolean {
    return this.db.prepare("SELECT 1 FROM buttons WHERE kind = 'outbox' AND outbox_id = ? LIMIT 1").get(id) !== undefined
  }

  outboxUnasked(since: number): number[] {
    return this.db.prepare(`SELECT id FROM outbox o WHERE state = 'failed' AND writer = 'durable' AND klass = 'answer' AND settled_at >= ?
        AND NOT EXISTS (SELECT 1 FROM buttons b WHERE b.kind = 'outbox' AND b.outbox_id = o.id) ORDER BY id`).all(since).map((r) => Number(r.id))
  }

  endShadowRows(now: number): number {
    return this.write(now, () => Number(this.db.prepare(
      "UPDATE outbox SET state = 'dropped', settled_at = ?, next_try_at = NULL WHERE settled_at IS NULL AND writer = 'shadow'").run(now).changes))
  }

  markUnknownAfterCrash(now: number): number {
    return this.write(now, () => {
      const parts = Number(this.db.prepare("UPDATE outbox_parts SET state = 'unknown', may_repeat = 1 WHERE state = 'sending'").run().changes)
      this.db.prepare("UPDATE outbox SET state = 'pending' WHERE state = 'sending'").run()
      return parts
    })
  }

  button(b: NewButton, now: number): number {
    return this.write(now, () => {
      const res = this.db.prepare(`INSERT INTO buttons
          (kind, ref, message_id, dm, inbox_id, outbox_id, payload, state, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'live', ?, ?)`).run(
        b.kind, b.ref, b.messageId, b.dm ? 1 : 0, b.inboxId, b.outboxId, this.toJson(b.payload), now, b.expiresAt,
      )
      return Number(res.lastInsertRowid)
    })
  }

  liveButtons(kind: string): ButtonRow[] {
    return this.db.prepare("SELECT * FROM buttons WHERE kind = ? AND state = 'live' ORDER BY id").all(kind).map(toButton)
  }

  buttonBy(kind: string, ref: string): ButtonRow | null {
    const r = this.db.prepare('SELECT * FROM buttons WHERE kind = ? AND ref = ?').get(kind, ref)
    return r ? toButton(r) : null
  }

  buttonsByRefPrefix(kind: string, prefix: string): ButtonRow[] {
    return this.db.prepare('SELECT * FROM buttons WHERE kind = ? AND substr(ref, 1, ?) = ? ORDER BY id').all(kind, prefix.length, prefix).map(toButton)
  }

  claim(id: number, action: string, pressKey: string, now: number, effect?: (tx: MessagesStore) => void): boolean {
    return this.write(now, () => {
      const res = this.db.prepare(`UPDATE buttons SET state = 'claimed', claimed_by = ?, press_key = ?
          WHERE id = ? AND state = 'live' AND expires_at > ?`).run(action, pressKey, id, now)
      if (Number(res.changes) !== 1) return false
      effect?.(this)
      return true
    })
  }

  finishButton(id: number, result: string, now: number): void {
    this.write(now, () => {
      const res = this.db.prepare("UPDATE buttons SET state = 'done', result = ?, settled_at = ? WHERE id = ? AND state = 'claimed'")
        .run(result, now, id)
      if (Number(res.changes) !== 1) throw new StateError(`button ${id} is not claimed`)
    })
  }

  updateButton(id: number, payload: unknown, now: number): void {
    this.write(now, () => {
      const res = this.db.prepare('UPDATE buttons SET payload = ? WHERE id = ?').run(this.toJson(payload), id)
      if (Number(res.changes) !== 1) throw new Error(`no button ${id}`)
    })
  }

  reviveButton(id: number, payload: unknown, now: number): boolean {
    return this.write(now, () => {
      const res = this.db.prepare("UPDATE buttons SET state = 'live', claimed_by = NULL, press_key = NULL, payload = ? WHERE id = ? AND state = 'claimed'")
        .run(this.toJson(payload), id)
      return Number(res.changes) === 1
    })
  }

  placeButton(id: number, messageId: MessageId, dm: boolean, now: number): void {
    this.write(now, () => {
      this.db.prepare('UPDATE buttons SET message_id = ?, dm = ? WHERE id = ?').run(String(messageId), dm ? 1 : 0, id)
    })
  }

  claimedButtons(): ButtonRow[] {
    return this.db.prepare("SELECT * FROM buttons WHERE state = 'claimed' ORDER BY id").all().map(toButton)
  }

  voidButton(id: number, now: number): void {
    this.write(now, () => {
      this.db.prepare("UPDATE buttons SET state = 'void', settled_at = ? WHERE id = ? AND state IN ('live', 'claimed')").run(now, id)
    })
  }

  expireButtons(now: number): ButtonRow[] {
    return this.write(now, () => {
      const rows = this.db.prepare("SELECT * FROM buttons WHERE state = 'live' AND expires_at <= ? ORDER BY id").all(now)
      const end = this.db.prepare("UPDATE buttons SET state = 'expired', settled_at = ? WHERE id = ?")
      return rows.map((r) => {
        end.run(now, Number(r.id))
        return { ...toButton(r), state: 'expired' as const, settledAt: now }
      })
    })
  }

  // The outbox helpers, inside a transaction the caller holds.
  // Takes the progress of the failed row `from` over into the new row `to` (see enqueue). In the same transaction as the
  // insert: a kill cannot leave the new row without it, and so cannot send a part that is through a second time.
  private carry(from: number, to: number, idemKey: string, now: number): void {
    const old = this.db.prepare("SELECT id FROM outbox WHERE id = ? AND idem_key = ? AND state = 'failed'").get(from, idemKey)
    if (!old) return
    const sent = this.db.prepare("UPDATE outbox_parts SET state = 'sent', message_id = ?, sent_at = ?, mark = ?, may_repeat = ? WHERE outbox_id = ? AND seq = ?")
    const maybe = this.db.prepare('UPDATE outbox_parts SET state = ?, may_repeat = 1, mark = ? WHERE outbox_id = ? AND seq = ?')
    for (const q of this.db.prepare('SELECT * FROM outbox_parts WHERE outbox_id = ? ORDER BY seq').all(from)) {
      const p = this.db.prepare('SELECT kind, body, path FROM outbox_parts WHERE outbox_id = ? AND seq = ?').get(to, Number(q.seq))
      if (!p || p.kind !== q.kind || p.body !== q.body || p.path !== q.path) continue
      const mark = q.mark === undefined ? null : q.mark
      if (q.state === 'sent' && q.message_id !== null) sent.run(q.message_id, q.sent_at ?? now, mark, q.may_repeat, to, Number(q.seq))
      else if (q.state === 'unknown' || Number(q.may_repeat) === 1) maybe.run(q.state === 'unknown' ? 'unknown' : 'pending', mark, to, Number(q.seq))
    }
    this.settleIfDone(to, now)
  }

  // A mark no part of the last seven days has (the parts of the row being written count: they are in the table already).
  private freshMark(now: number): string {
    const taken = this.db.prepare(`SELECT 1 FROM outbox_parts p JOIN outbox o ON o.id = p.outbox_id
        WHERE p.mark = ? AND o.created_at > ? LIMIT 1`)
    let mark = this.makeMark()
    for (let i = 1; i < MARK_TRIES && taken.get(mark, now - MARK_KEEP_MS); i++) mark = this.makeMark()
    return mark
  }

  private openOutbox(id: number): void {
    const r = this.db.prepare('SELECT settled_at FROM outbox WHERE id = ?').get(id)
    if (!r) throw new Error(`no outbox row ${id}`)
    if (r.settled_at !== null) throw new StateError(`outbox row ${id} is settled`)
  }

  private partRow(outboxId: number, seq: number): Rec {
    const r = this.db.prepare('SELECT * FROM outbox_parts WHERE outbox_id = ? AND seq = ?').get(outboxId, seq)
    if (!r) throw new Error(`no part ${seq} of outbox ${outboxId}`)
    return r
  }

  private partState(outboxId: number, seq: number): string {
    return String(this.partRow(outboxId, seq).state)
  }

  private partOptional(outboxId: number, seq: number): boolean {
    return Number(this.partRow(outboxId, seq).optional) === 1
  }

  // When no part is left to send, the row is sent: the last part sent or skipped settles it.
  private settleIfDone(id: number, now: number): void {
    const left = this.db.prepare("SELECT COUNT(*) AS n FROM outbox_parts WHERE outbox_id = ? AND state NOT IN ('sent', 'skipped')").get(id)
    if (Number(left?.n) === 0) {
      this.db.prepare("UPDATE outbox SET state = 'sent', settled_at = ?, next_try_at = NULL WHERE id = ?").run(now, id)
    }
  }

  private withParts(r: Rec): OutboxRow {
    const parts = this.db.prepare('SELECT * FROM outbox_parts WHERE outbox_id = ? ORDER BY seq').all(Number(r.id)).map(toOutboxPart)
    return toOutbox(r, parts)
  }

  heartbeat(now: number): void {
    this.write(now, () => undefined)
  }

  lastAlive(): number {
    return Number(this.db.prepare('SELECT last_alive_at FROM meta').get()?.last_alive_at ?? 0)
  }

  markStop(clean: boolean, now: number): void {
    this.write(now, () => {
      this.db.prepare('UPDATE meta SET last_stop = ?').run(clean ? 'clean' : null)
    })
  }

  prune(now: number, keepMs: number): { inbox: number; outbox: number; buttons: number } {
    const cutoff = now - keepMs
    const counts = this.write(now, () => {
      const del = (table: string): number =>
        Number(this.db.prepare(`DELETE FROM ${table} WHERE settled_at IS NOT NULL AND settled_at < ?`).run(cutoff).changes)
      return { inbox: del('inbox'), outbox: del('outbox'), buttons: del('buttons') }
    })
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return counts
  }

  close(): void {
    this.db.close()
  }
}

// A folder for the file: private (0700), made if missing.
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32' && (statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700)
}

// Creates an empty file private before SQLite opens it: its -wal and -shm get the same mode.
function createPrivateFile(path: string): void {
  closeSync(openSync(path, 'a', 0o600))
  chmodSync(path, 0o600)
}

// Moves the file and its -wal and -shm aside, under a name that says why. Returns the new main file path.
function setAside(path: string, kind: 'damaged' | 'newer', at: number): string {
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-')
  const label = kind === 'newer' ? 'newer' : 'corrupt'
  let target = `${path}.${label}-${stamp}`
  for (let n = 2; existsSync(target); n++) target = `${path}.${label}-${stamp}-${n}`
  renameSync(path, target)
  for (const side of ['-wal', '-shm']) {
    if (existsSync(path + side)) renameSync(path + side, target + side)
  }
  return target
}

// Opens the message store in `stateDir` (':memory:' for a memory store). The folder is created private if missing.
export function openMessages(stateDir: string, opts: MessagesOptions): MessagesStore {
  return new Messages(stateDir, opts)
}
