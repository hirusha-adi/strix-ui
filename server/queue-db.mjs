import { constants } from 'node:fs'
import { chmod, lstat, open, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

const invalid = (message, status = 422) => Object.assign(new Error(message), { status })
const initial = () => ({ schemaVersion: 2, maxConcurrent: 1, jobs: [], updatedAt: new Date().toISOString() })

async function secureFile(path) {
  try {
    const file = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    await file.close()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink()) throw invalid('Queue database path must be a regular file.')
  if (info.mode & 0o077) await chmod(path, 0o600)
}

async function oldState(path) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) throw invalid('Legacy queue path must be a regular file.')
    const value = JSON.parse(await readFile(path, 'utf8'))
    if (!Array.isArray(value.jobs) || !Number.isInteger(value.maxConcurrent)) {
      throw invalid('Legacy queue state is invalid.')
    }
    return { schemaVersion: 2, maxConcurrent: value.maxConcurrent,
      jobs: value.jobs, updatedAt: value.updatedAt || new Date().toISOString() }
  } catch (error) {
    if (error.code === 'ENOENT') return initial()
    throw error
  }
}

function connect(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

export async function readQueueStore(path, legacyPath) {
  await secureFile(path)
  const db = connect(path)
  try {
    let settings
    try {
      settings = db.prepare("SELECT value FROM settings WHERE key = 'state'").get()
    } catch (error) {
      if (!String(error.message).includes('no such table: settings')) throw error
    }
    if (!settings) {
      // Only touch the old JSON during first migration. Subsequent viewer
      // polls are read-only and never depend on the old file's availability.
      const legacy = await oldState(legacyPath)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('BEGIN IMMEDIATE')
      try {
        db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        db.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, payload TEXT NOT NULL)')
        db.exec('CREATE INDEX IF NOT EXISTS jobs_ordinal ON jobs (ordinal)')
        settings = db.prepare("SELECT value FROM settings WHERE key = 'state'").get()
        if (!settings) {
          const value = JSON.stringify({ maxConcurrent: legacy.maxConcurrent, updatedAt: legacy.updatedAt })
          db.prepare("INSERT INTO settings (key, value) VALUES ('state', ?)").run(value)
          const insert = db.prepare('INSERT INTO jobs (id, ordinal, payload) VALUES (?, ?, ?)')
          legacy.jobs.forEach((job, index) => insert.run(job.id, index, JSON.stringify(job)))
          settings = { value }
        }
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
    }
    const meta = JSON.parse(settings.value)
    const jobs = db.prepare('SELECT payload FROM jobs ORDER BY ordinal').all().map(row => JSON.parse(row.payload))
    return { schemaVersion: 2, maxConcurrent: meta.maxConcurrent, updatedAt: meta.updatedAt, jobs }
  } finally { db.close() }
}

export async function writeQueueStore(path, state) {
  await secureFile(path)
  const db = connect(path)
  try {
    const prior = new Map(db.prepare('SELECT id, ordinal, payload FROM jobs').all().map(row => [row.id, row]))
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare("UPDATE settings SET value = ? WHERE key = 'state'").run(JSON.stringify({
        maxConcurrent: state.maxConcurrent, updatedAt: state.updatedAt,
      }))
      const upsert = db.prepare('INSERT INTO jobs (id, ordinal, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET ordinal=excluded.ordinal, payload=excluded.payload')
      const remove = db.prepare('DELETE FROM jobs WHERE id = ?')
      state.jobs.forEach((job, index) => {
        const payload = JSON.stringify(job)
        const old = prior.get(job.id)
        if (!old || old.ordinal !== index || old.payload !== payload) upsert.run(job.id, index, payload)
        prior.delete(job.id)
      })
      for (const id of prior.keys()) remove.run(id)
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  } finally { db.close() }
}

export async function hasPendingQueueJobs(path) {
  let info
  try { info = await lstat(path) }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
  if (!info.isFile() || info.isSymbolicLink()) throw invalid('Queue database path must be a regular file.')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return !!db.prepare("SELECT 1 FROM jobs WHERE json_extract(payload, '$.status') IN ('queued', 'starting', 'running') LIMIT 1").get()
  } finally { db.close() }
}
