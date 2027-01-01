import { pipeline } from 'node:stream/promises'
import Assembler from 'stream-json/assembler.js'
import ignore from 'stream-json/filters/ignore.js'

// Only these fields contribute to a run summary. Keep one element definition
// per array so every finding and target survives, even those with no title.
const runFields = {
  run_name: true, status: true, scan_mode: true, start_time: true, end_time: true,
  targets_info: [{ original: true, details: { target_url: true } }],
  llm_usage: { requests: true, total_tokens: true, cost: true, observed_cost: true },
  scan_results: { executive_summary: true, technical_analysis: true },
}
const findingFields = [{
  id: true, title: true, target: true, endpoint: true, timestamp: true, severity: true, cvss: true,
  cwe: true, confidence: true, fix_effort: true, method: true, finding_class: true,
  agent_id: true, fingerprint: true,
}]
const wrappedFindings = { vulnerabilities: findingFields }
const coverageFields = {
  summary: { surfaces_reviewed: true, gaps: true },
  completeness: { complete: true },
}

export async function readIndexJson(file, path) {
  // Native parsing is faster on ordinary runs. On large files, skip request
  // histories, evidence, etc. before they can accumulate in the JS heap.
  if ((await file.stat()).size <= 2 * 1024 * 1024) return JSON.parse(await file.readFile('utf8'))

  const filter = keys => {
    let fields = path === 'run.json' ? runFields : path === 'coverage.json' ? coverageFields :
      typeof keys[0] === 'number' ? findingFields : wrappedFindings
    for (const key of keys) {
      if (Array.isArray(fields) && typeof key === 'number') fields = fields[0]
      else if (Object.hasOwn(fields, key)) fields = fields[key]
      else return true
    }
    return false
  }
  const tokens = ignore.withParserAsStream({ filter, streamValues: false, packStrings: false })
  const result = new Assembler()
  await pipeline(file.createReadStream(), tokens, async source => {
    let value = ''
    for await (const token of source) {
      if (token.name === 'stringChunk') {
        // Only the presence of the embedded report belongs in the index.
        if (result.key === 'executive_summary' || result.key === 'technical_analysis') value = true
        else value += token.value
      } else if (token.name === 'endString') {
        // V8 can keep a whole source chunk alive via a short title slice.
        // Copy only the selected UTF-16 code units into the long-lived index.
        result.stringValue(typeof value === 'string' ? Buffer.from(value, 'utf16le').toString('utf16le') : value)
        value = ''
      } else result.consume(token)
    }
  })
  return result.current
}
