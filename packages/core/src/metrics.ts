/**
 * Scoped metrics: the numbers for one time range at one level of the owner's
 * drill-down — All projects → Project → PRD — and the level below it.
 *
 * Semantics (docs/ARCHITECTURE.md "Metrics surfaces"; docs/spec/task-records.md §Scoped metrics):
 *
 * - Range is half-open [from, to), both bounds optional (unbounded = all time),
 *   compared against ISO-UTC `created_at` values after normalizing the bounds
 *   with `new Date(x).toISOString()`.
 * - A task counts when its own `created_at` is in range. Runs (runtime, cost,
 *   tokens) and verifications count by THEIR own `created_at`, attributed to the
 *   bucket of the task they belong to — so a PRD created last month still shows
 *   the runs it had this week.
 * - Every task lands in exactly one bucket, so nothing is counted twice:
 *     project = the task's own `tasks.project` (children inherit it at creation);
 *     PRD     = the root (parent_id NULL) it reaches through same-project parent
 *               links, when that root is a PRD — it grew children, is planning,
 *               or was intaken from a document (`doc:` context), the same rule
 *               as the dashboard's PRD list;
 *     loose   = a task of the project outside every PRD tree (a standalone root
 *               task, or an orphan whose parent is gone).
 * - A PRD total covers the root and every descendant exactly once; a project
 *   total is the sum of its PRDs plus its loose bucket; All is the sum of every
 *   registered project, archived ones included (flagged `archived`).
 * - Totals at every level are the sum of that level's breakdown rows.
 * - Breakdown: All → one row per project (every registered project, zero rows
 *   included); Project → one row per PRD with activity in range, plus a "loose"
 *   row when the project has loose activity; PRD → one row for the PRD's own
 *   task ("self": its planning, assembly and verification runs) plus one row
 *   per direct child subtree with activity in range.
 * - Runs whose usage was not recorded (released/expired runs carry NULL usage)
 *   are still counted in `runs.total` and `durationMs`; `costRecorded` and
 *   `tokensRecorded` say for how many runs cost/tokens were recorded.
 */
import type { Store } from './store.ts'
import { TASK_STATES, type TaskState } from './types.ts'
import { purgedBeforeKey } from './purge.ts'

/** Owner setting written by retention cleanup: records of this project older than the ISO value may have been deleted. */
export const PURGED_BEFORE_PREFIX = 'purgedBefore:'
export { purgedBeforeKey }

/** A bad metrics request; `status` is the HTTP status the API answers with. */
export class MetricsInputError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 = 400
  ) {
    super(message)
    this.name = 'MetricsInputError'
  }
}

export interface MetricsQuery {
  /** Inclusive lower bound; any Date.parse-able form. Omitted = unbounded. */
  from?: string
  /** Exclusive upper bound; any Date.parse-able form. Omitted = unbounded. */
  to?: string
  project?: string
  prdId?: string
}

export interface MetricsTotals {
  tasks: { total: number; byState: Record<TaskState, number> }
  runs: {
    total: number
    /** Runs whose cost_usd was recorded (coverage for costUsd). */
    costRecorded: number
    /** Runs whose input or output token count was recorded (coverage for the token totals). */
    tokensRecorded: number
    durationMs: number
    costUsd: number
    inputTokens: number
    outputTokens: number
  }
  verifications: { total: number; pass: number; fail: number }
}

export type BreakdownKind = 'project' | 'prd' | 'loose' | 'self' | 'subtree'

export interface BreakdownRow {
  kind: BreakdownKind
  /** project id, PRD root id, the PRD's own id (self), or the direct child id (subtree); null for loose. */
  id: string | null
  label: string
  /** Projects only. */
  archived?: boolean
  /** Task state of the row's task (prd, self, subtree). */
  state?: TaskState
  /** Where clicking the row drills to; absent = no deeper level. */
  drill?: { project: string; prd?: string }
  totals: MetricsTotals
}

export interface RetentionNotice {
  /** True when some project in scope may have lost records inside the range. */
  limited: boolean
  /** The latest cutoff among the limiting projects (records before it may be gone); null when not limited. */
  purgedBefore: string | null
  /** Every project in scope with a known cutoff, limiting or not. */
  projects: { projectId: string; purgedBefore: string; source: 'watermark' | 'purge-event'; limited: boolean }[]
  /** True when only some of the projects in scope are limited (All projects: "in some projects"). */
  partial: boolean
  /**
   * The sentence for API clients, its date in UTC; null when not limited. The
   * CLI and the dashboard build the same sentence with retentionText from
   * `purgedBefore` and `partial`, dated in the viewer's time zone (the zone
   * they show the range in).
   */
  message: string | null
}

export interface ScopedMetrics {
  range: { from: string | null; to: string | null }
  scope: {
    level: 'all' | 'project' | 'prd'
    project: { id: string; name: string; archived: boolean } | null
    prd: { id: string; title: string; state: TaskState } | null
  }
  totals: MetricsTotals
  breakdown: { level: 'project' | 'prd' | 'subtree'; rows: BreakdownRow[] }
  retention: RetentionNotice
}

export function emptyTotals(): MetricsTotals {
  return {
    tasks: { total: 0, byState: Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number> },
    runs: { total: 0, costRecorded: 0, tokensRecorded: 0, durationMs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 },
    verifications: { total: 0, pass: 0, fail: 0 },
  }
}

/** a += b, in place. */
export function addTotals(a: MetricsTotals, b: MetricsTotals): MetricsTotals {
  a.tasks.total += b.tasks.total
  for (const s of TASK_STATES) a.tasks.byState[s] += b.tasks.byState[s]
  for (const k of Object.keys(a.runs) as (keyof MetricsTotals['runs'])[]) a.runs[k] += b.runs[k]
  a.verifications.total += b.verifications.total
  a.verifications.pass += b.verifications.pass
  a.verifications.fail += b.verifications.fail
  return a
}

function isEmpty(t: MetricsTotals): boolean {
  return t.tasks.total === 0 && t.runs.total === 0 && t.verifications.total === 0
}

/** Validate and normalize a range to ISO-UTC; throws MetricsInputError. */
export function normalizeRange(from?: string | null, to?: string | null): { from: string | null; to: string | null } {
  const norm = (raw: string | null | undefined, name: string): string | null => {
    if (raw == null || raw === '') return null
    const t = Date.parse(raw)
    if (Number.isNaN(t)) throw new MetricsInputError(`${name} must be a parseable date, got '${raw}'`)
    return new Date(t).toISOString()
  }
  const f = norm(from, 'from')
  const t = norm(to, 'to')
  if (f && t && f >= t) throw new MetricsInputError(`from (${f}) must be before to (${t})`)
  return { from: f, to: t }
}

/** Range presets shared by the CLI and the dashboard: the window ending now. */
export const RANGE_PRESETS = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, all: null } as const
export type RangePreset = keyof typeof RANGE_PRESETS

export function presetRange(preset: string, now = Date.now()): { from: string | null; to: string | null } {
  if (!(preset in RANGE_PRESETS)) throw new MetricsInputError(`range must be one of ${Object.keys(RANGE_PRESETS).join(', ')}, got '${preset}'`)
  const ms = RANGE_PRESETS[preset as RangePreset]
  return ms == null ? { from: null, to: null } : { from: new Date(now - ms).toISOString(), to: null }
}

// -- SQL ---------------------------------------------------------------------------

/** A root is a PRD when it grew a tree, is being planned, or came from a document (cf. ProgressContext.isPrd). */
const IS_PRD = `(r.state = 'planning'
  OR EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = r.id)
  OR EXISTS (SELECT 1 FROM json_each(r.context) WHERE json_each.value LIKE 'doc:%'))`

interface ScopeSql {
  cte: string
  params: unknown[]
  /** SQL expression over `s` (the scoped CTE) giving the breakdown key. */
  key: string
}

function scopeSql(level: 'all' | 'project' | 'prd', project: string | null, prdId: string | null): ScopeSql {
  // tree(id, project, prd, top): every task reachable from a PRD root through
  // same-project parent links; `top` is the root's direct child the task sits
  // under (NULL for the root itself). Each task has one parent, so each is
  // reached at most once: no double counting.
  const rootWhere: string[] = ['r.parent_id IS NULL']
  const params: unknown[] = []
  if (level === 'prd') {
    rootWhere.push('r.id = ?')
    params.push(prdId)
  } else {
    if (project != null) {
      rootWhere.push('r.project = ?')
      params.push(project)
    }
    rootWhere.push(IS_PRD)
  }
  const tree = `tree(id, project, prd, top) AS (
      SELECT r.id, r.project, r.id, NULL FROM tasks r WHERE ${rootWhere.join(' AND ')}
      UNION
      SELECT t.id, t.project, tree.prd, COALESCE(tree.top, t.id)
        FROM tasks t JOIN tree ON t.parent_id = tree.id AND +t.project = tree.project
    )`
  if (level === 'prd') {
    return { cte: `WITH RECURSIVE ${tree}, s AS (SELECT id, project, prd, top FROM tree)`, params, key: `COALESCE(s.top, '')` }
  }
  const projWhere = project != null ? 'WHERE t.project = ?' : ''
  if (project != null) params.push(project)
  const scoped = `s AS (SELECT t.id, t.project, tree.prd, tree.top FROM tasks t LEFT JOIN tree ON tree.id = t.id ${projWhere})`
  return {
    cte: `WITH RECURSIVE ${tree}, ${scoped}`,
    params,
    key: level === 'all' ? 's.project' : `COALESCE(s.prd, '')`,
  }
}

function rangeSql(col: string, range: { from: string | null; to: string | null }): { sql: string; params: string[] } {
  const parts: string[] = []
  const params: string[] = []
  if (range.from) {
    parts.push(`${col} >= ?`)
    params.push(range.from)
  }
  if (range.to) {
    parts.push(`${col} < ?`)
    params.push(range.to)
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params }
}

/** Per breakdown key: the totals of every task, run and verification in scope and range. */
function aggregate(store: Store, scope: ScopeSql, range: { from: string | null; to: string | null }): Map<string, MetricsTotals> {
  const out = new Map<string, MetricsTotals>()
  const at = (k: string): MetricsTotals => out.get(k) ?? out.set(k, emptyTotals()).get(k)!

  const tr = rangeSql('t.created_at', range)
  const taskRows = store.db
    .prepare(
      `${scope.cte} SELECT ${scope.key} AS k, t.state AS state, COUNT(*) AS n
       FROM s JOIN tasks t ON t.id = s.id WHERE 1 = 1${tr.sql} GROUP BY k, t.state`
    )
    .all(...scope.params, ...tr.params) as { k: string; state: TaskState; n: number }[]
  for (const r of taskRows) {
    const tot = at(r.k)
    tot.tasks.total += r.n
    if (r.state in tot.tasks.byState) tot.tasks.byState[r.state] += r.n
  }

  const rr = rangeSql('x.created_at', range)
  const runRows = store.db
    .prepare(
      `${scope.cte} SELECT ${scope.key} AS k,
         COUNT(*) AS total,
         COALESCE(SUM(x.cost_usd IS NOT NULL), 0) AS cost_recorded,
         COALESCE(SUM(x.input_tokens IS NOT NULL OR x.output_tokens IS NOT NULL), 0) AS tokens_recorded,
         COALESCE(SUM(x.duration_ms), 0) AS duration_ms,
         COALESCE(SUM(x.cost_usd), 0) AS cost_usd,
         COALESCE(SUM(x.input_tokens), 0) AS input_tokens,
         COALESCE(SUM(x.output_tokens), 0) AS output_tokens
       FROM s JOIN runs x ON x.task_id = s.id WHERE 1 = 1${rr.sql} GROUP BY k`
    )
    .all(...scope.params, ...rr.params) as Record<string, number | string>[]
  for (const r of runRows) {
    const runs = at(r.k as string).runs
    runs.total += r.total as number
    runs.costRecorded += r.cost_recorded as number
    runs.tokensRecorded += r.tokens_recorded as number
    runs.durationMs += r.duration_ms as number
    runs.costUsd += r.cost_usd as number
    runs.inputTokens += r.input_tokens as number
    runs.outputTokens += r.output_tokens as number
  }

  const verRows = store.db
    .prepare(
      `${scope.cte} SELECT ${scope.key} AS k, COUNT(*) AS total,
         COALESCE(SUM(x.verdict = 'pass'), 0) AS pass, COALESCE(SUM(x.verdict = 'fail'), 0) AS fail
       FROM s JOIN verifications x ON x.task_id = s.id WHERE 1 = 1${rr.sql} GROUP BY k`
    )
    .all(...scope.params, ...rr.params) as { k: string; total: number; pass: number; fail: number }[]
  for (const r of verRows) {
    const v = at(r.k).verifications
    v.total += r.total
    v.pass += r.pass
    v.fail += r.fail
  }
  return out
}

function taskInfo(store: Store, ids: string[]): Map<string, { title: string; state: TaskState; createdAt: string }> {
  const out = new Map<string, { title: string; state: TaskState; createdAt: string }>()
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500)
    const rows = store.db
      .prepare(`SELECT id, title, state, created_at FROM tasks WHERE id IN (${batch.map(() => '?').join(',')})`)
      .all(...batch) as { id: string; title: string; state: TaskState; created_at: string }[]
    for (const r of rows) out.set(r.id, { title: r.title, state: r.state, createdAt: r.created_at })
  }
  return out
}

/** The retention notice for the projects in scope over `range`. */
export function retentionNotice(store: Store, projectIds: string[], range: { from: string | null }): RetentionNotice {
  // Purge events cover what the watermarks may not (purges recorded before
  // the watermarks existed). A project-scoped purge (`project`) is covered by
  // that project's watermark, and one that deleted nothing removed nothing:
  // both are ignored. One that lists the projects it deleted from applies to
  // those only; a legacy event without that list may have touched any project.
  let globalCutoff: string | null = null
  const perProject = new Map<string, string>()
  const purgeRows = store.db.prepare(`SELECT data FROM events WHERE type = 'purge' AND task_id IS NULL`).all() as { data: string }[]
  for (const r of purgeRows) {
    let data: { cutoff?: unknown; project?: unknown; tasks?: unknown; projects?: unknown }
    try {
      data = JSON.parse(r.data) as typeof data
    } catch {
      continue
    }
    const cutoff = data.cutoff
    if (typeof cutoff !== 'string' || Number.isNaN(Date.parse(cutoff))) continue
    if (data.project !== undefined && data.project !== null) continue
    if (data.tasks === 0) continue
    const iso = new Date(cutoff).toISOString()
    if (Array.isArray(data.projects)) {
      for (const p of data.projects) {
        if (typeof p !== 'string') continue
        const cur = perProject.get(p)
        if (!cur || iso > cur) perProject.set(p, iso)
      }
      continue
    }
    if (!globalCutoff || iso > globalCutoff) globalCutoff = iso
  }
  const projects: RetentionNotice['projects'] = []
  for (const id of projectIds) {
    const evIso = [globalCutoff, perProject.get(id) ?? null].filter((x): x is string => !!x).sort().at(-1)
    let best: { iso: string; source: 'watermark' | 'purge-event' } | null = evIso ? { iso: evIso, source: 'purge-event' } : null
    const raw = store.projects.getSetting(purgedBeforeKey(id))
    if (raw && !Number.isNaN(Date.parse(raw))) {
      const iso = new Date(raw).toISOString()
      if (!best || iso > best.iso) best = { iso, source: 'watermark' }
    }
    if (!best) continue
    // records older than the cutoff may be gone: the range is affected when it starts before it
    const limited = range.from == null || range.from < best.iso
    projects.push({ projectId: id, purgedBefore: best.iso, source: best.source, limited })
  }
  const limiting = projects.filter((p) => p.limited)
  const purgedBefore = limiting.length ? limiting.map((p) => p.purgedBefore).sort().at(-1)! : null
  const partial = purgedBefore != null && limiting.length < projectIds.length
  return {
    limited: purgedBefore != null,
    purgedBefore,
    projects,
    partial,
    message: purgedBefore ? retentionText(purgedBefore, { partial, timeZone: 'UTC' }) : null,
  }
}

/**
 * Metrics for one scope and range, with the breakdown one level down. Throws
 * MetricsInputError on a bad range (400), an unknown project or PRD (404), or a
 * PRD that is not a root task or not in the named project (400).
 */
export function scopedMetrics(store: Store, query: MetricsQuery = {}): ScopedMetrics {
  const range = normalizeRange(query.from, query.to)
  const projectId = query.project || null
  const prdId = query.prdId || null

  let level: 'all' | 'project' | 'prd' = 'all'
  let project: ScopedMetrics['scope']['project'] = null
  let prd: ScopedMetrics['scope']['prd'] = null
  if (projectId) {
    const p = store.projects.get(projectId)
    if (!p) throw new MetricsInputError(`unknown project '${projectId}'`, 404)
    project = { id: p.id, name: p.name, archived: p.status === 'archived' }
    level = 'project'
  }
  if (prdId) {
    const row = store.db.prepare(`SELECT id, title, state, project, parent_id FROM tasks WHERE id = ?`).get(prdId) as
      | { id: string; title: string; state: TaskState; project: string; parent_id: string | null }
      | undefined
    if (!row) throw new MetricsInputError(`unknown PRD '${prdId}'`, 404)
    if (row.parent_id) {
      const root = store.rootOf(prdId)
      throw new MetricsInputError(`task '${prdId}' is not a PRD (it has a parent)${root.parentId ? '' : `; its PRD is '${root.id}'`}`)
    }
    if (project && row.project !== project.id) throw new MetricsInputError(`PRD '${prdId}' belongs to project '${row.project}', not '${project.id}'`)
    if (!project) {
      const p = store.projects.get(row.project)
      project = { id: row.project, name: p?.name ?? row.project, archived: p?.status === 'archived' }
    }
    prd = { id: row.id, title: row.title, state: row.state }
    level = 'prd'
  }

  const sums = aggregate(store, scopeSql(level, project?.id ?? null, prd?.id ?? null), range)
  const rows: BreakdownRow[] = []
  let projectIds: string[]

  if (level === 'all') {
    const registered = store.projects.list({ includeArchived: true })
    const known = new Set(registered.map((p) => p.id))
    for (const p of registered) {
      rows.push({ kind: 'project', id: p.id, label: p.name, archived: p.status === 'archived', drill: { project: p.id }, totals: sums.get(p.id) ?? emptyTotals() })
    }
    // tasks of a project the registry does not know (should not happen: tasks register their project)
    for (const [k, t] of sums) {
      if (!known.has(k)) rows.push({ kind: 'project', id: k, label: k, archived: false, drill: { project: k }, totals: t })
    }
    projectIds = rows.map((r) => r.id!)
  } else if (level === 'project') {
    const ids = [...sums.keys()].filter((k) => k !== '')
    const info = taskInfo(store, ids)
    const prdRows = ids
      .map((id): BreakdownRow => ({
        kind: 'prd',
        id,
        label: info.get(id)?.title ?? id,
        state: info.get(id)?.state,
        drill: { project: project!.id, prd: id },
        totals: sums.get(id)!,
      }))
      .filter((r) => !isEmpty(r.totals))
      // newest PRD first
      .sort((a, b) => (info.get(b.id!)?.createdAt ?? '').localeCompare(info.get(a.id!)?.createdAt ?? '') || a.id!.localeCompare(b.id!))
    rows.push(...prdRows)
    const loose = sums.get('')
    if (loose && !isEmpty(loose)) rows.push({ kind: 'loose', id: null, label: 'Tasks outside any PRD', totals: loose })
    projectIds = [project!.id]
  } else {
    const self = sums.get('') ?? emptyTotals()
    rows.push({ kind: 'self', id: prd!.id, label: 'PRD task itself', state: prd!.state, totals: self })
    const ids = [...sums.keys()].filter((k) => k !== '')
    const info = taskInfo(store, ids)
    rows.push(
      ...ids
        .map((id): BreakdownRow => ({ kind: 'subtree', id, label: info.get(id)?.title ?? id, state: info.get(id)?.state, totals: sums.get(id)! }))
        .filter((r) => !isEmpty(r.totals))
        // plan order
        .sort((a, b) => (info.get(a.id!)?.createdAt ?? '').localeCompare(info.get(b.id!)?.createdAt ?? '') || a.id!.localeCompare(b.id!))
    )
    projectIds = [project!.id]
  }

  const totals = rows.reduce((acc, r) => addTotals(acc, r.totals), emptyTotals())
  return {
    range,
    scope: { level, project, prd },
    totals,
    breakdown: { level: level === 'all' ? 'project' : level === 'project' ? 'prd' : 'subtree', rows },
    retention: retentionNotice(store, projectIds, range),
  }
}

/** "cost recorded for 12 of 15 runs" — the coverage line both the CLI and the dashboard print. */
export function coverageText(runs: MetricsTotals['runs']): string {
  if (runs.total === 0) return 'no runs in this range'
  const part = (n: number, what: string) => (n === runs.total ? `${what} recorded for all ${runs.total} runs` : `${what} recorded for ${n} of ${runs.total} runs`)
  return runs.costRecorded === runs.tokensRecorded
    ? part(runs.costRecorded, 'cost and tokens')
    : `${part(runs.costRecorded, 'cost')}; ${part(runs.tokensRecorded, 'tokens')}`
}

/**
 * "Detail before Nov 1, 2026 was cleaned up; …" — "… cleaned up in some
 * projects; …" when only some projects in scope are limited. Dated in
 * `timeZone` (default: this process's local zone).
 */
export function retentionText(purgedBefore: string, opts: { partial?: boolean; timeZone?: string } = {}): string {
  const day = new Date(purgedBefore).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', ...(opts.timeZone ? { timeZone: opts.timeZone } : {}) })
  return `Detail before ${day} was cleaned up${opts.partial ? ' in some projects' : ''}; totals for this range may be incomplete.`
}
