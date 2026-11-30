import { childKind, planChildKey, PLANNER_ROLE, WorkerOutcomeSchema, type PlanOutput, type WorkerOutcome } from '@maop/core'
import type { Catalog } from '@maop/catalog'

/** Every role a plan names that the catalog does not have, or null when all exist. */
export function checkPlanRoles(plan: PlanOutput, catalog: Catalog): string | null {
  const missing: string[] = []
  const known = (r: string) => r === PLANNER_ROLE || catalog.getRole(r) !== undefined
  if (plan.children.length === 0 && plan.role && !known(plan.role)) missing.push(`${plan.role} (single)`)
  for (const c of plan.children) {
    if (childKind(c) === 'task' && c.role && !known(c.role)) missing.push(`${c.role} (child "${planChildKey(c)}")`)
  }
  if (plan.parent?.mode === 'combine' && !known(plan.parent.role)) missing.push(`${plan.parent.role} (parent combine)`)
  if (!plan.parent && plan.children.length && plan.role && !known(plan.role)) missing.push(`${plan.role} (parent combine)`)
  return missing.length ? `plan names roles not in the catalog: ${missing.join(', ')}` : null
}

/**
 * Check an outcome before the fenced write. An outcome the store would refuse
 * as invalid becomes a `failed` outcome naming why, so the store's retry and
 * backoff apply now instead of the claim waiting out its lease. A planner's
 * plan must also name only catalog roles.
 */
export function checkOutcome(outcome: WorkerOutcome, catalog: Catalog, planning: boolean): WorkerOutcome {
  const parsed = WorkerOutcomeSchema.safeParse(outcome)
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    return { status: 'failed', notes: `outcome rejected: ${why}`.slice(0, 2000), usage: outcome.usage }
  }
  if (planning && parsed.data.plan) {
    if (parsed.data.plan.children.length && !parsed.data.plan.assessment) {
      return {
        status: 'failed',
        notes: 'outcome rejected: plan.assessment is required: say whether the work is single, flat or oversized, and why',
        usage: outcome.usage,
      }
    }
    const roles = checkPlanRoles(parsed.data.plan, catalog)
    if (roles) return { status: 'failed', notes: `outcome rejected: ${roles}`, usage: outcome.usage }
  }
  return outcome
}
