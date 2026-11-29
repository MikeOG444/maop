import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { WorkerOutcomeSchema, type WorkerOutcome } from '@maop/core'

export interface ParsedOutcome {
  outcome: WorkerOutcome
  source: 'file' | 'text' | 'fallback'
}

/**
 * All TOP-LEVEL fenced ```json blocks, in order of appearance. A line-based
 * scan (simple heuristic, not a full CommonMark parser) that only opens a json
 * block on an unindented ```json line outside any other fence, and treats an
 * unindented fence of >= 4 backticks (or ~~~) as an outer container whose
 * contents — quoted examples included — are skipped entirely. This keeps the
 * prompt's own protocol examples, restated or quoted by the agent, from being
 * mistaken for the real outcome.
 */
function fencedJsonBlocks(text: string): string[] {
  const out: string[] = []
  const lines = text.split(/\r?\n/)
  let outer: { char: string; len: number } | null = null // non-json fence we are inside
  let json: string[] | null = null // lines of the json block being collected

  for (const line of lines) {
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(line)
    if (json != null) {
      if (fence && fence[1]!.startsWith('`') && fence[2]!.trim() === '') {
        out.push(json.join('\n') + '\n')
        json = null
      } else {
        json.push(line)
      }
      continue
    }
    if (outer != null) {
      if (fence && fence[1]![0] === outer.char && fence[1]!.length >= outer.len && fence[2]!.trim() === '') {
        outer = null
      }
      continue
    }
    if (!fence) continue
    const [, marks, info] = fence as unknown as [string, string, string]
    if (marks === '```' && info.trim() === 'json') {
      json = []
    } else {
      // any other unindented fence opens a container; its contents are not top level
      outer = { char: marks[0] as string, len: marks.length }
    }
  }
  return out
}

function tryParse(raw: string): { outcome: WorkerOutcome } | { error: string } {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (err) {
    return { error: `not valid JSON: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (typeof data !== 'object' || data === null || !('status' in data)) {
    return { error: "missing 'status' field" }
  }
  const parsed = WorkerOutcomeSchema.safeParse(data)
  if (!parsed.success) return { error: `failed WorkerOutcomeSchema: ${parsed.error.message}` }
  return { outcome: parsed.data }
}

/**
 * Worker outcome protocol: strongly prefer `<workspace>/.maop/outcome.json` —
 * prepareWorkspace deletes any leftover file BEFORE each run (and it is also
 * deleted after reading), so when the file exists it was written by this
 * attempt and is trustworthy. The text fallback is weaker: an agent quoting
 * examples or restating the protocol can emit JSON blocks that look like
 * outcomes, so only the LAST top-level fenced ```json block of the final
 * message is considered (blocks indented or nested inside another code fence
 * are ignored). Anything unparseable becomes a `failed` outcome — the store's
 * retry/backoff machinery handles it from there.
 */
export function parseOutcome(finalText: string, workspaceDir: string): ParsedOutcome {
  const problems: string[] = []

  const file = join(workspaceDir, '.maop', 'outcome.json')
  if (existsSync(file)) {
    let raw: string | null = null
    try {
      raw = readFileSync(file, 'utf8')
    } catch (err) {
      problems.push(`outcome file unreadable: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      rmSync(file, { force: true })
    } catch {
      // best-effort cleanup; a leftover file is caught by the delete-on-read above next time
    }
    if (raw != null && raw.trim() !== '') {
      const res = tryParse(raw)
      if ('outcome' in res) return { outcome: res.outcome, source: 'file' }
      problems.push(`outcome file ${res.error}`)
    }
  }

  // Only the LAST top-level json block can be the outcome (the prompt requires
  // the outcome to be the final fenced block): accepting an earlier block
  // would let a trailing quoted example shadow, or be shadowed by, real output.
  const blocks = fencedJsonBlocks(finalText)
  if (blocks.length > 0) {
    const raw = blocks[blocks.length - 1] as string
    const res = tryParse(raw)
    if ('outcome' in res) return { outcome: res.outcome, source: 'text' }
    problems.push(`last json block ${res.error}`)
  }

  const detail = problems.length ? problems.join('; ') : 'no outcome file and no fenced json block with a status field'
  return {
    outcome: {
      status: 'failed',
      notes: `unparseable outcome: ${detail} :: ${finalText.slice(0, 500)}`,
    },
    source: 'fallback',
  }
}
