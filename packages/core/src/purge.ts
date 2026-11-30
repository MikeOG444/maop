/**
 * Purge eligibility: the ONE computation that decides which terminal task
 * records may be deleted. `Store.purge` (dry run and real), the cleanup
 * preview and the cleanup apply (cleanup.ts) all read it, so a preview can
 * never promise something the apply would refuse, or the other way round.
 *
 * A candidate is a task in one of the requested terminal states, last updated
 * before the cutoff, optionally limited to one project. A candidate is
 * rescued (kept, with a reason) while anything still needs it; rescues are
 * transitive and computed to a fixpoint (execution.md §7).
 */
import type Database from 'better-sqlite3'
import type { TaskState } from './types.ts'

export const PURGE_DEFAULT_STATES: readonly TaskState[] = ['done', 'canceled', 'superseded']
export const PURGEABLE_STATES: readonly TaskState[] = ['done', 'canceled', 'superseded', 'failed']

/**
 * The settings key holding a project's purge watermark: the latest cutoff
 * (ISO timestamp) of any applied purge that deleted records of that project.
 * Records last updated before it may be gone, so metrics over an earlier
 * range are incomplete.
 */
export function purgedBeforeKey(projectId: string): string {
  return `purgedBefore:${projectId}`
}

export interface PurgeEligibilityInput {
  before: string
  states: readonly TaskState[]
  /** Only candidates in this project (every task still counts as a potential survivor). */
  project?: string
  /** Also allow PRD trees whose result was published / merged / pushed (default false: kept). */
  includePublished?: boolean
}

/** Outbox kinds whose success means a result left MAOP (git-delivery.ts RESULT_ACTION). */
const PUBLISHED_KINDS = ['maop.publish', 'maop.merge', 'maop.push']
export const PUBLISHED_KEPT_REASON = 'published result — pass --include-published to forget it'

/** Roots with a succeeded publish/merge/push action, with the branch they were published as. */
export function publishedResults(db: Database.Database): Map<string, { branch: string | null }> {
  const out = new Map<string, { branch: string | null }>()
  const rows = db
    .prepare(
      `SELECT task_id, kind, payload, result FROM external_actions
        WHERE status = 'succeeded' AND task_id IS NOT NULL AND kind IN (${PUBLISHED_KINDS.map(() => '?').join(',')})
        ORDER BY created_at`
    )
    .all(...PUBLISHED_KINDS) as { task_id: string; kind: string; payload: string; result: string | null }[]
  for (const r of rows) {
    const cur = out.get(r.task_id) ?? { branch: null }
    if (r.kind === 'maop.publish' && !cur.branch) {
      const res = parse<{ branch?: unknown }>(r.result, {})
      const pay = parse<{ branch?: unknown }>(r.payload, {})
      const b = typeof res.branch === 'string' ? res.branch : typeof pay.branch === 'string' ? pay.branch : null
      cur.branch = b
    }
    out.set(r.task_id, cur)
  }
  return out
}

export interface PurgeEligibility {
  taskIds: string[]
  skipped: { id: string; reason: string }[]
}

function parse<T>(text: string | null | undefined, fallback: T): T {
  if (text == null) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

export function validatePurgeStates(states: readonly TaskState[]): void {
  if (states.length === 0) throw new Error('purge: states must be non-empty')
  for (const s of states) {
    if (!PURGEABLE_STATES.includes(s)) {
      throw new Error(`purge: state '${s}' is not terminal (allowed: ${PURGEABLE_STATES.join(', ')})`)
    }
  }
}

/** Read-only; call it inside the transaction that acts on the result. */
export function purgeEligibility(db: Database.Database, input: PurgeEligibilityInput): PurgeEligibility {
  const ph = input.states.map(() => '?').join(',')
  const candidates = (
    input.project !== undefined
      ? db
          .prepare(`SELECT id FROM tasks WHERE state IN (${ph}) AND updated_at < ? AND project = ?`)
          .all(...input.states, input.before, input.project)
      : db.prepare(`SELECT id FROM tasks WHERE state IN (${ph}) AND updated_at < ?`).all(...input.states, input.before)
  ) as { id: string }[]

  // deps is a JSON array column, so references are resolved here, not in SQL
  const allTasks = db.prepare(`SELECT id, parent_id, deps, superseded_by FROM tasks`).all() as {
    id: string
    parent_id: string | null
    deps: string
    superseded_by: string | null
  }[]
  const childrenOf = new Map<string, string[]>()
  const dependentsOf = new Map<string, string[]>()
  // superseded task id(s) pointing at a replacement: the replacement is
  // non-purgeable while any of them survives, or the survivor's
  // superseded_by would dangle.
  const supersededPointersAt = new Map<string, string[]>()
  for (const t of allTasks) {
    if (t.parent_id) push(childrenOf, t.parent_id, t.id)
    for (const dep of parse<string[]>(t.deps, [])) push(dependentsOf, dep, t.id)
    if (t.superseded_by) push(supersededPointersAt, t.superseded_by, t.id)
  }

  // A delivery's links name other tasks' exact verified deliveries (a parent
  // rolls up its children). While the linking task survives, the linked
  // deliveries must too, or its result would point at nothing.
  const linkedBy = new Map<string, string[]>()
  for (const d of db.prepare(`SELECT task_id, artifact FROM deliveries WHERE artifact LIKE '%"links"%'`).all() as {
    task_id: string
    artifact: string
  }[]) {
    const links = parse<{ artifact?: unknown; links?: { taskId?: unknown; deliveryId?: unknown }[] }>(d.artifact, {}).links
    if (!Array.isArray(links)) continue
    for (const l of links) {
      if (typeof l?.taskId === 'string' && l.taskId !== d.task_id) push(linkedBy, l.taskId, d.task_id)
    }
  }

  const idSet = (sql: string) => new Set((db.prepare(sql).all() as { task_id: string }[]).map((r) => r.task_id))
  const pendingDecisions = idSet(`SELECT DISTINCT task_id FROM decisions WHERE status = 'pending' AND task_id IS NOT NULL`)
  // Defense in depth: a terminal task should never carry an active claim,
  // but if one somehow does, purging would delete the claim out from under
  // a live worker.
  const activeClaimTasks = idSet(`SELECT DISTINCT task_id FROM claims WHERE status = 'active'`)
  // Transactional-outbox safety: a pending/in-flight/unknown external
  // action must survive (idempotency key included) until it is resolved.
  const unresolvedActionTasks = idSet(
    `SELECT DISTINCT task_id FROM external_actions WHERE status IN ('pending','in_flight','unknown') AND task_id IS NOT NULL`
  )

  // Skips are transitive: a rescued task counts as live for everything it
  // depends on, for its parent, and for every delivery it links, so iterate
  // until the set is stable.
  const purgeSet = new Set(candidates.map((r) => r.id))
  const skipped: { id: string; reason: string }[] = []
  // A published result's whole tree is kept unless the caller opts in: its
  // branch stays in the repository, and forgetting the records would leave
  // `maop result` with nothing to say about it.
  if (!input.includePublished) {
    const keep = new Set<string>()
    const stack = [...publishedResults(db).keys()]
    while (stack.length) {
      const id = stack.pop()!
      if (keep.has(id)) continue
      keep.add(id)
      stack.push(...(childrenOf.get(id) ?? []))
    }
    for (const id of [...purgeSet]) {
      if (keep.has(id)) {
        purgeSet.delete(id)
        skipped.push({ id, reason: PUBLISHED_KEPT_REASON })
      }
    }
  }
  const survivor = (list: string[] | undefined) => (list ?? []).find((x) => !purgeSet.has(x))
  let changed = true
  while (changed) {
    changed = false
    for (const id of [...purgeSet]) {
      let reason: string | null = null
      if (pendingDecisions.has(id)) reason = 'pending decision'
      if (!reason && activeClaimTasks.has(id)) reason = 'active claim'
      if (!reason && unresolvedActionTasks.has(id)) reason = 'unresolved external action'
      if (!reason) {
        const live = survivor(childrenOf.get(id))
        if (live) reason = `child ${live} is not purgeable`
      }
      if (!reason) {
        const live = survivor(dependentsOf.get(id))
        if (live) reason = `dependency of surviving task ${live}`
      }
      if (!reason) {
        const live = survivor(supersededPointersAt.get(id))
        if (live) reason = `superseded_by target of surviving task ${live}`
      }
      if (!reason) {
        const live = survivor(linkedBy.get(id))
        if (live) reason = `delivery linked by the result of surviving task ${live}`
      }
      if (reason) {
        purgeSet.delete(id)
        skipped.push({ id, reason })
        changed = true
      }
    }
  }
  return { taskIds: [...purgeSet].sort(), skipped }
}
