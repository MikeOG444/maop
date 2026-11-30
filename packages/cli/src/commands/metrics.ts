import {
  coverageText,
  MetricsInputError,
  presetRange,
  RANGE_PRESETS,
  retentionText,
  scopedMetrics,
  TASK_STATES,
  type MetricsTotals,
  type ScopedMetrics,
} from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop metrics')} — totals for one time range: All projects → Project → PRD

Usage: maop metrics [--project id] [--prd id] [--range 24h|7d|30d|all] [--from ISO] [--to ISO] [--json]

Options:
  --project id   Scope to one project (breakdown: its PRDs + tasks outside any PRD)
  --prd id       Scope to one PRD root task (breakdown: the PRD's own task + each direct child subtree)
  --range R      24h, 7d, 30d, all, or any <N>d/<N>h/<N>m, ending now (default 7d)
  --from ISO     Range start, inclusive (instead of --range)
  --to ISO       Range end, exclusive (default: now / unbounded)
  --json         Print the same object GET /api/metrics/scoped returns

A task counts when it was created in the range; runs (runtime, cost, tokens)
and verifications count by their own time. A PRD counts its root and every
descendant once; a project is its PRDs plus tasks outside any PRD; All is every
project, archived ones included.`

function usd(v: number): string {
  return '$' + (Math.abs(v) >= 1 || v === 0 ? v.toFixed(2) : v.toFixed(4))
}

function dur(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 120) return `${s}s`
  const m = Math.round(s / 60)
  return m < 120 ? `${m}m` : `${(m / 60).toFixed(1)}h`
}

function states(t: MetricsTotals): string {
  return TASK_STATES.filter((s) => t.tasks.byState[s] > 0)
    .map((s) => `${s} ${t.tasks.byState[s]}`)
    .join(', ')
}

/** Resolve the CLI range flags to the {from, to} the core and the API take. */
export function resolveRange(opts: { range?: string; from?: string; to?: string }, now = Date.now()): { from?: string; to?: string } {
  if (opts.range && (opts.from || opts.to)) throw new CliError('use either --range or --from/--to, not both')
  if (opts.from || opts.to) return { from: opts.from, to: opts.to }
  // any <N>d / <N>h / <N>m ending now, the same form cleanup's --older-than takes
  const m = opts.range ? /^(\d+)([dhm])$/.exec(opts.range) : null
  if (m && !(opts.range! in RANGE_PRESETS)) {
    const unit = m[2] === 'd' ? 86_400_000 : m[2] === 'h' ? 3_600_000 : 60_000
    return { from: new Date(now - Number(m[1]) * unit).toISOString() }
  }
  try {
    const r = presetRange(opts.range ?? '7d', now)
    return { from: r.from ?? undefined, to: r.to ?? undefined }
  } catch (err) {
    if (err instanceof MetricsInputError) throw new CliError(`--range expects ${Object.keys(RANGE_PRESETS).join('|')} or <N>d / <N>h / <N>m, got '${opts.range}'`)
    throw err
  }
}

export function formatMetrics(m: ScopedMetrics): string {
  const out: string[] = []
  const where =
    m.scope.level === 'all'
      ? 'All projects'
      : m.scope.level === 'project'
        ? `Project ${m.scope.project!.name} (${m.scope.project!.id})${m.scope.project!.archived ? ' [archived]' : ''}`
        : `PRD ${m.scope.prd!.id} "${truncate(m.scope.prd!.title, 50)}" in ${m.scope.project!.id}`
  // the range and the retention date are both shown in the local time zone
  const local = (iso: string) => new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })
  const range =
    m.range.from || m.range.to
      ? `${m.range.from ? local(m.range.from) : 'beginning'} → ${m.range.to ? local(m.range.to) : 'now'}  [${m.range.from ?? '…'}, ${m.range.to ?? '…'})`
      : 'all time'
  out.push(bold(`MAOP metrics — ${where}`))
  out.push(dim(`range ${range}`))
  if (m.retention.purgedBefore) out.push(`\n! ${retentionText(m.retention.purgedBefore, { partial: m.retention.partial })}`)

  const t = m.totals
  out.push(`\n${bold('TOTALS')}`)
  out.push(`  tasks created   ${t.tasks.total}${t.tasks.total ? dim(`  (${states(t)})`) : ''}`)
  out.push(`  runs            ${t.runs.total}   runtime ${dur(t.runs.durationMs)}`)
  out.push(`  cost            ${usd(t.runs.costUsd)}   tokens in/out ${t.runs.inputTokens}/${t.runs.outputTokens}`)
  out.push(dim(`                  ${coverageText(t.runs)}`))
  out.push(`  verifications   ${t.verifications.total}   pass ${t.verifications.pass}   fail ${t.verifications.fail}`)

  const label = m.breakdown.level === 'project' ? 'BY PROJECT' : m.breakdown.level === 'prd' ? 'BY PRD' : 'BY SUBTREE'
  out.push(`\n${bold(label)}`)
  if (m.breakdown.rows.length === 0) out.push(dim('  nothing in this range'))
  else {
    const rows = m.breakdown.rows.map((r) => [
      r.id ?? '-',
      truncate(r.label, 40) + (r.archived ? ' [archived]' : ''),
      String(r.totals.tasks.total),
      String(r.totals.runs.total),
      dur(r.totals.runs.durationMs),
      usd(r.totals.runs.costUsd),
      `${r.totals.runs.costRecorded}/${r.totals.runs.total}`,
      `${r.totals.runs.inputTokens}/${r.totals.runs.outputTokens}`,
      `${r.totals.verifications.pass}/${r.totals.verifications.fail}`,
    ])
    out.push(table(['id', 'name', 'tasks', 'runs', 'runtime', 'cost', 'cost rec', 'tokens in/out', 'v-pass/fail'], rows))
    const next = m.breakdown.rows.find((r) => r.drill)
    if (next) out.push(dim(`\ndrill down: maop metrics --project ${next.drill!.project}${next.drill!.prd ? ` --prd ${next.drill!.prd}` : ''}`))
  }
  return out.join('\n')
}

export async function cmdMetrics(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { project: 'string', prd: 'string', range: 'string', from: 'string', to: 'string', json: 'boolean' }, 'metrics')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const range = resolveRange({ range: args.str('range'), from: args.str('from'), to: args.str('to') })
  const { store } = openContext()
  try {
    let m: ScopedMetrics
    try {
      m = scopedMetrics(store, { ...range, project: args.str('project'), prdId: args.str('prd') })
    } catch (err) {
      if (err instanceof MetricsInputError) throw new CliError(err.message)
      throw err
    }
    console.log(args.bool('json') ? JSON.stringify(m, null, 2) : formatMetrics(m))
    return 0
  } finally {
    store.close()
  }
}
