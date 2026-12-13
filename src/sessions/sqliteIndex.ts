import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { SessionMeta } from './service.js'

export interface TranscriptPosition {
  bytes: number
  identity: string
  modified: number
}

export interface IndexEntry {
  meta: SessionMeta
  position?: TranscriptPosition
  fixedTitle: boolean
}

const schema = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, shortId TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
    title TEXT, messageCount INTEGER NOT NULL, compactFailureCount INTEGER, lastTurnFailed INTEGER,
    coordination TEXT, checkpoints TEXT, fixedTitle INTEGER NOT NULL,
    bytes INTEGER, identity TEXT, modified REAL
  ) STRICT;
  CREATE INDEX byShortId ON sessions(shortId);
  CREATE INDEX byUpdatedAt ON sessions(updatedAt DESC);
  CREATE TABLE deletions (id TEXT PRIMARY KEY) STRICT;
`

class DamagedIndex extends Error {}

type Row = Record<string, SQLOutputValue>

function decode(row: Row): IndexEntry {
  const meta: SessionMeta = {
    id: String(row.id), shortId: String(row.shortId),
    createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
    messageCount: Number(row.messageCount),
  }
  if (row.title !== null) meta.title = String(row.title)
  if (row.compactFailureCount !== null) meta.compactFailureCount = Number(row.compactFailureCount)
  if (row.lastTurnFailed !== null) meta.lastTurnFailed = Boolean(row.lastTurnFailed)
  if (row.coordination !== null) meta.coordination = JSON.parse(String(row.coordination))
  if (row.checkpoints !== null) meta.checkpoints = JSON.parse(String(row.checkpoints))
  const entry: IndexEntry = { meta, fixedTitle: Boolean(row.fixedTitle) }
  const position = decodePosition(row)
  if (position) entry.position = position
  return entry
}

function decodePosition(row: Row): TranscriptPosition | undefined {
  if (row.bytes === null) return
  return { bytes: Number(row.bytes), identity: String(row.identity), modified: Number(row.modified) }
}

const upsert = `INSERT INTO sessions
    (id, shortId, createdAt, updatedAt, title, messageCount, compactFailureCount, lastTurnFailed,
     coordination, checkpoints, fixedTitle, bytes, identity, modified)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      updatedAt=excluded.updatedAt, title=excluded.title, messageCount=excluded.messageCount,
      compactFailureCount=excluded.compactFailureCount, lastTurnFailed=excluded.lastTurnFailed,
      coordination=excluded.coordination, checkpoints=excluded.checkpoints, fixedTitle=excluded.fixedTitle,
      bytes=excluded.bytes, identity=excluded.identity, modified=excluded.modified`

function put(statement: StatementSync, { meta, position, fixedTitle }: IndexEntry): void {
  statement.run(
    meta.id, meta.shortId, meta.createdAt, meta.updatedAt, meta.title ?? null, meta.messageCount,
    meta.compactFailureCount ?? null, meta.lastTurnFailed === undefined ? null : Number(meta.lastTurnFailed),
    JSON.stringify(meta.coordination) ?? null, JSON.stringify(meta.checkpoints) ?? null, Number(fixedTitle),
    position?.bytes ?? null, position?.identity ?? null, position?.modified ?? null,
  )
}

function get(db: DatabaseSync, id: string): IndexEntry | undefined {
  const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(id)
  return row && decode(row)
}

function sqliteCode(error: unknown): number {
  return Number((error as { errcode?: number }).errcode) & 255
}

// Only retry database operations. File appends must never be replayed on SQLITE_BUSY.
async function withDatabase<T>(file: string, readOnly: boolean, run: (db: DatabaseSync) => T): Promise<T> {
  const deadline = Date.now() + 5000
  for (;;) {
    let db: DatabaseSync | undefined
    try {
      if (!readOnly && !existsSync(file)) throw new Error(`会话索引不存在 ${file}`)
      db = new DatabaseSync(file, { readOnly, timeout: 0 })
      if (!readOnly) db.exec('BEGIN IMMEDIATE')
      const result = run(db)
      if (!readOnly) db.exec('COMMIT')
      return result
    } catch (error) {
      if (sqliteCode(error) !== 5 || Date.now() >= deadline) throw error
    } finally {
      db?.close()
    }
    await setTimeout(10)
  }
}

export class SqliteIndex {
  private readonly writes = new Set<Promise<unknown>>()
  readonly file: string
  readonly marker: string

  constructor(dir: string) {
    this.file = join(dir, 'index.sqlite')
    this.marker = this.file + '.ready'
  }

  get migrated(): boolean {
    return existsSync(this.marker)
  }

  // Called only under the migration lock. Never quarantine a busy or newer database.
  async inspect(): Promise<'ready' | 'new' | 'recover'> {
    if (!existsSync(this.file)) return this.migrated ? 'recover' : 'new'
    try {
      // Open writable so SQLite can roll back a hot journal left by a terminated writer.
      await withDatabase(this.file, false, db => {
        const version = db.prepare('PRAGMA user_version').get()!.user_version
        if (version !== 1 && version !== 0) throw new Error(`不支持的会话索引版本 ${version}`)
        if (version === 0 || db.prepare('PRAGMA quick_check(1)').get()!.quick_check !== 'ok') {
          throw new DamagedIndex('会话索引完整性检查失败')
        }
        const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
          WHERE type='table' AND name IN ('sessions','deletions')`).get()
        if (tables?.n !== 2) throw new DamagedIndex('会话索引缺少数据表')
        const invalid = db.prepare(`SELECT 1 FROM sessions
          WHERE (checkpoints IS NOT NULL AND NOT json_valid(checkpoints))
             OR (coordination IS NOT NULL AND NOT json_valid(coordination)) LIMIT 1`).get()
        if (invalid) throw new DamagedIndex('会话索引元数据损坏')
      })
      if (!this.migrated) await writeFile(this.marker, '1\n')
      return 'ready'
    } catch (error) {
      if (![11, 26].includes(sqliteCode(error)) && !(error instanceof DamagedIndex)) throw error
      const backup = this.file + '.damaged-' + Date.now()
      for (const suffix of ['-wal', '-shm', '-journal', '']) {
        if (existsSync(this.file + suffix)) await rename(this.file + suffix, backup + suffix)
      }
      return 'recover'
    }
  }

  async publish(entries: IndexEntry[]): Promise<void> {
    const temp = this.file + '.building'
    const db = new DatabaseSync(temp)
    try {
      db.exec('BEGIN; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS deletions;' + schema)
      const insert = db.prepare(upsert)
      const lookup = db.prepare('SELECT * FROM sessions WHERE id=?')
      for (const [i, entry] of entries.entries()) {
        put(insert, entry)
        const actual = decode(lookup.get(entry.meta.id)!)
        if (!isDeepStrictEqual(actual, JSON.parse(JSON.stringify(entry)))) {
          throw new Error(`会话索引迁移校验失败 ${entry.meta.id}`)
        }
        if (i % 64 === 63) await setImmediate()
      }
      if (db.prepare('SELECT count(*) AS n FROM sessions').get()!.n !== entries.length) {
        throw new Error('会话索引迁移数量不一致')
      }
      db.exec('PRAGMA user_version=1; COMMIT')
    } finally {
      db.close()
    }
    await rename(temp, this.file)
    await writeFile(this.marker, '1\n')
  }

  positions(): Promise<Map<string, TranscriptPosition | undefined>> {
    return withDatabase(this.file, true, db => {
      const rows = db.prepare('SELECT id, bytes, identity, modified FROM sessions').all()
      return new Map(rows.map(row => [String(row.id), decodePosition(row)]))
    })
  }

  emptyBefore(cutoff: string): Promise<SessionMeta[]> {
    return withDatabase(this.file, true, db =>
      db.prepare('SELECT * FROM sessions WHERE messageCount=0 AND updatedAt < ?').all(cutoff).map(row => decode(row).meta))
  }

  newest(): Promise<SessionMeta[]> {
    return withDatabase(this.file, true, db =>
      db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC LIMIT 1').all().map(row => decode(row).meta))
  }

  list(): Promise<SessionMeta[]> {
    return withDatabase(this.file, true, db =>
      db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC').all().map(row => decode(row).meta))
  }

  get(id: string): Promise<IndexEntry | undefined> {
    return withDatabase(this.file, true, db => get(db, id))
  }

  resolve(key: string): Promise<SessionMeta | undefined> {
    return withDatabase(this.file, true, db => {
      const exact = get(db, key)
      if (exact) return exact.meta
      const short = db.prepare('SELECT * FROM sessions WHERE shortId=? LIMIT 2').all(key)
      if (short.length) return short.length === 1 ? decode(short[0]).meta : undefined
      const rows = db.prepare(`SELECT * FROM sessions
        WHERE (id >= ? AND id < ?) OR (shortId >= ? AND shortId < ?) LIMIT 2`)
        .all(key, key + '\u{10ffff}', key, key + '\u{10ffff}')
      return rows.length === 1 ? decode(rows[0]).meta : undefined
    })
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.writes)
  }

  private async write<T>(run: (db: DatabaseSync) => T): Promise<T> {
    const pending = withDatabase(this.file, false, run)
    this.writes.add(pending)
    try {
      return await pending
    } finally {
      this.writes.delete(pending)
    }
  }

  change(id: string, update: (current: IndexEntry | undefined) => IndexEntry | undefined): Promise<boolean> {
    return this.write(db => {
      const next = update(get(db, id))
      if (!next) return false
      put(db.prepare(upsert), next)
      return true
    })
  }

  pendingDeletes(): Promise<string[]> {
    return withDatabase(this.file, true, db => db.prepare('SELECT id FROM deletions').all().map(row => String(row.id)))
  }

  beginDelete(id: string): Promise<void> {
    return this.write(db => {
      db.prepare('INSERT OR IGNORE INTO deletions VALUES (?)').run(id)
      db.prepare('DELETE FROM sessions WHERE id=?').run(id)
    })
  }

  finishDelete(id: string): Promise<void> {
    return this.write(db => { db.prepare('DELETE FROM deletions WHERE id=?').run(id) })
  }
}
