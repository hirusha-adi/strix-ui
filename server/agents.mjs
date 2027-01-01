import { join } from 'node:path'
import { invalid, openFile } from './runs.mjs'
import { withAgentDatabase } from './table.mjs'

const typeNames = new Set(['message', 'function_call', 'function_call_output', 'reasoning'])
const previewSize = 4096
const partSize = 32768

function integer(params, name, fallback) {
  const value = params.get(name)
  if (value === null) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid('Invalid ' + name)
  return Number(value)
}

async function metadata(directory, runId, id) {
  if (!id) return null
  const agent = { id, name: id, status: 'unknown', parentId: null }
  // The database may outlive agents.json, or Strix may be rewriting it.
  // Metadata is optional. The complete file remains available in Files.
  let file
  try {
    file = await openFile(directory, runId + '/.state/agents.json')
    if ((await file.stat()).size > 2 * 1024 * 1024) return agent
    const data = JSON.parse(await file.readFile('utf8'))
    const field = key => typeof data?.[key]?.[id] === 'string' ? data[key][id].slice(0, 256) : null
    return {
      id, name: field('names') || id, status: field('statuses') || 'unknown', parentId: field('parent_of'),
    }
  } catch {
    return agent
  } finally {
    await file?.close()
  }
}

// Keep search and rendering on the same fields. A damaged row still has a
// readable text fallback, and a multi-part content array retains every part.
const messages = `
  WITH source AS (
    SELECT id, session_id, created_at, message_data,
           CASE WHEN json_valid(message_data) THEN message_data ELSE '{}' END data
    FROM agent_messages
  ), events AS (
    SELECT id, session_id, created_at,
      coalesce(data ->> '$.type', 'message') kind,
      coalesce(data ->> '$.role', '') role,
      coalesce(data ->> '$.name', '') name,
      cast(coalesce(
        CASE WHEN json_array_length(data, '$.content') = 1 THEN data ->> '$.content[0].text' END,
        data ->> '$.content', data ->> '$.arguments', data ->> '$.output',
        CASE WHEN json_array_length(data, '$.summary') = 1 THEN data ->> '$.summary[0].text' END,
        data ->> '$.summary', message_data, ''
      ) AS TEXT) body
    FROM source
  )`

export async function readAgentTimeline(directory, runId, params) {
  if (!runId || runId.startsWith('.') || /[/\\\0:]/.test(runId)) throw invalid('Invalid run ID')
  const agent = params.get('agent') || ''
  const query = params.get('q')?.trim() || ''
  const type = params.get('type')
  const order = params.get('order') ?? 'desc'
  const offset = integer(params, 'offset', 0)
  const limit = integer(params, 'limit', 20)
  const event = integer(params, 'event', null)
  const start = integer(params, 'start', 0)
  if (agent.length > 256 || query.length > 256 || limit < 1 || limit > 50 ||
      (type && !typeNames.has(type)) || !['asc', 'desc'].includes(order) ||
      (start && event === null)) throw invalid('Invalid timeline filter or page size')

  const clauses = []
  const values = []
  if (event !== null) { clauses.push('id = ?'); values.push(event) }
  if (agent) { clauses.push('session_id = ?'); values.push(agent) }
  if (type) { clauses.push('kind = ?'); values.push(type) }
  if (query) {
    clauses.push("instr(lower(kind || ' ' || role || ' ' || name || ' ' || body), lower(?)) > 0")
    values.push(query)
  }
  const filtered = 'FROM events' + (clauses.length ? ' WHERE ' + clauses.join(' AND ') : '')
  const size = event === null ? previewSize : partSize
  const path = runId + '/.state/agents.db'
  const file = await openFile(directory, path)
  try {
    const selected = await metadata(directory, runId, agent)
    return await withAgentDatabase(join(directory, path), db => {
      const total = db.prepare(`${messages} SELECT count(*) AS total ${filtered}`).get(...values).total
      const events = db.prepare(`${messages}
        SELECT id, substr(coalesce(session_id, ''), 1, 256) agentId, substr(coalesce(created_at, ''), 1, 64) time,
               substr(kind, 1, 64) type, substr(role, 1, 64) role, substr(name, 1, 128) name,
               substr(body, ?, ?) text, length(body) length,
               CASE WHEN ? <> '' THEN instr(lower(body), lower(?)) - 1 ELSE -1 END AS matchIndex
        ${filtered} ORDER BY id ${order} LIMIT ? OFFSET ?
      `).all(start + 1, size, query, query, ...values, limit, offset)
      for (const row of events) {
        row.truncated = row.length > start + size
        row.matchStart = row.matchIndex > 0 ? Math.floor(row.matchIndex / partSize) * partSize : 0
      }
      return { agent: selected, events, total, limit, offset, start, size }
    })
  } finally {
    await file.close()
  }
}
