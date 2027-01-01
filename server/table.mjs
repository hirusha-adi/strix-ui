import { constants, copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { invalid } from './runs.mjs'

const tables = new Map([
  ['agent_messages', ['id', 'session_id', 'message_data', 'created_at']],
  ['agent_sessions', ['session_id', 'created_at', 'updated_at']],
])

export async function readTable(filename, params, send) {
  const table = params.get('table') ?? 'agent_messages'
  const columns = tables.get(table)
  const offset = Number(params.get('offset') ?? 0)
  const limit = Number(params.get('limit') ?? 50)
  if (!columns) throw invalid('Unknown agent table')
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalid('Invalid page size or offset')
  }

  const session = params.get('session')
  const where = session ? 'WHERE session_id = ?' : ''
  const args = session ? [session] : []
  const order = table === 'agent_messages' ? 'id' : 'created_at, session_id'
  return withAgentDatabase(filename, async db => {
    const total = db.prepare(`SELECT count(*) AS total FROM ${table} ${where}`).get(...args).total
    // A single message can be much larger than an ordinary result row. Keep
    // the snapshot open until the response has consumed the page iterator.
    const rows = db.prepare(`
      SELECT ${columns.join(', ')} FROM ${table} ${where}
      ORDER BY ${order} LIMIT ? OFFSET ?
    `).iterate(...args, limit, offset)
    return await send({ table, columns, total, offset, limit }, rows)
  })
}

export async function withAgentDatabase(filename, read) {
  // Use a new immutable snapshot for each page. This also avoids creating
  // journal or shared-memory files in the scan directory.
  const { DatabaseSync } = await import('node:sqlite')
  const uri = pathToFileURL(filename).href + '?mode=ro&immutable=1'
  let db, temp
  try {
    try {
      db = new DatabaseSync(uri, { readOnly: true })
    } catch (error) {
      // Older Node releases cannot open SQLite URIs. Opening a WAL database
      // directly can create sidecar files even with a read-only connection.
      if (error.errcode !== 14) throw error // SQLITE_CANTOPEN
      temp = await mkdtemp(join(tmpdir(), 'strix-ui-'))
      const copy = join(temp, 'agents.db')
      await copyFile(filename, copy, constants.COPYFILE_FICLONE)
      db = new DatabaseSync(copy, { readOnly: true })
    }
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    return await read(db)
  } catch {
    throw invalid('Unable to read this agent database', 422)
  } finally {
    db?.close()
    if (temp) await rm(temp, { recursive: true, force: true })
  }
}
