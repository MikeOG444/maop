import { describe, expect, it } from 'vitest'
import { PlanOutputSchema } from '@maop/core'
import type { Catalog } from '@maop/catalog'
import { checkPlanRoles, checkOutcome } from '../src/plan-check.ts'

const catalog = { getRole: (n: string) => (['planner', 'implementer', 'verifier', 'tech-writer'].includes(n) ? { config: { name: n } } : undefined) } as unknown as Catalog
const child = (key: string, role?: string) => ({ key, title: key, outcome: 'o', owner: 'human:m', role, acceptanceCriteria: ['c'], deliverable: 'd', scope: { notes: 's' } })

describe('checkPlanRoles', () => {
  it('a valid plan passes', () => {
    expect(checkPlanRoles(PlanOutputSchema.parse({ assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'combine', role: 'tech-writer' }, children: [child('a', 'implementer')] }), catalog)).toBeNull()
  })
  it('unknown roles are named: task children, a single role, and a combine role', () => {
    const plan = PlanOutputSchema.parse({ assessment: { size: 'flat', rationale: 'r' }, parent: { mode: 'combine', role: 'editor' }, children: [child('a', 'designer')] })
    expect(checkPlanRoles(plan, catalog)).toBe('plan names roles not in the catalog: designer (child "a"), editor (parent combine)')
    expect(checkPlanRoles(PlanOutputSchema.parse({ assessment: { size: 'single', rationale: 'r' }, role: 'poet' }), catalog)).toMatch(/poet \(single\)/)
  })
})

describe('checkOutcome', () => {
  it('turns an outcome the store would reject into a failed outcome with the reason, so it retries now', () => {
    const r = checkOutcome({ status: 'delivered', plan: { assessment: { size: 'single', rationale: 'r' } } } as never, catalog, true)
    expect(r.status).toBe('failed')
    expect(r.notes).toMatch(/^outcome rejected: .*single: set role/)
  })
  it('passes a valid outcome through unchanged', () => {
    const o = { status: 'delivered' as const, artifact: { kind: 'text' as const, summary: 's', content: 'c' } }
    expect(checkOutcome(o, catalog, false)).toBe(o)
  })
})
