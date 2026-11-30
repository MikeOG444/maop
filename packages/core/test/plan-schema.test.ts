import { describe, expect, it } from 'vitest'
import { planChildKey, resolvedClosing, WorkerOutcomeSchema, PlanOutputSchema } from '../src/index.ts'
import { fullSpec } from './helpers.ts'

const task = (key: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title: key }), key, ...extra })
const brief = (key: string, extra: Record<string, unknown> = {}) => ({ ...fullSpec({ title: key, role: undefined, deliverable: '' }), key, ...extra })
const assess = (size: string) => ({ size, rationale: `because ${size}` })

function check(plan: unknown): { ok: boolean; message: string } {
  const r = WorkerOutcomeSchema.safeParse({ status: 'delivered', plan })
  return { ok: r.success, message: r.success ? '' : r.error.message.replaceAll('\\"', '"') }
}

describe('plan contract v2', () => {
  it('single needs a role and no children', () => {
    expect(check({ assessment: assess('single'), role: 'implementer' }).ok).toBe(true)
    expect(check({ assessment: assess('single') }).message).toMatch(/single: set role/)
    expect(check({ assessment: assess('single'), role: 'implementer', children: [task('a')] }).message).toMatch(/single: no children/)
  })

  it('flat must not contain briefs', () => {
    expect(check({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [task('a'), task('b')] }).ok).toBe(true)
    expect(check({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [task('a'), brief('b')] }).message).toMatch(/flat: "b" is a brief/)
  })

  it('oversized needs at least one brief', () => {
    expect(check({ assessment: assess('oversized'), parent: { mode: 'assemble' }, children: [brief('a'), task('b')] }).ok).toBe(true)
    expect(check({ assessment: assess('oversized'), parent: { mode: 'assemble' }, children: [task('a')] }).message).toMatch(/oversized: no child is a brief/)
  })

  it('a task child needs a role and at least one acceptance criterion', () => {
    const m = check({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [task('a', { kind: 'task', role: undefined, acceptanceCriteria: [] })] }).message
    expect(m).toMatch(/"a": a task needs a role/)
    expect(m).toMatch(/"a": needs at least one acceptance criterion/)
  })

  it('a brief needs an outcome and at least one acceptance criterion', () => {
    const m = check({ assessment: assess('oversized'), parent: { mode: 'assemble' }, children: [brief('a', { outcome: '', acceptanceCriteria: [] })] }).message
    expect(m).toMatch(/"a": needs an outcome/)
    expect(m).toMatch(/"a": needs at least one acceptance criterion/)
  })

  it('a plan with children needs a parent closing, or a legacy role', () => {
    expect(check({ assessment: assess('flat'), children: [task('a')] }).message).toMatch(/parent: say how the parent closes/)
    expect(check({ role: 'implementer', children: [task('a')] }).ok).toBe(true) // legacy
  })

  it('new plans need an explicit key on every child', () => {
    const { key: _k, ...keyless } = task('a')
    expect(check({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [keyless] }).message).toMatch(/needs an explicit key/)
  })

  it('rejects dependsOn outside the sibling set', () => {
    for (const ref of ['t_123', 'cousin']) {
      const m = check({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [task('a', { dependsOn: [ref] })] }).message
      expect(m).toContain(`unknown key "${ref}"`)
    }
  })

  it('legacy role + children resolves to combine; parent.mode wins when given', () => {
    expect(resolvedClosing(PlanOutputSchema.parse({ role: 'implementer', children: [task('a')] }))).toEqual({ mode: 'combine', role: 'implementer' })
    expect(resolvedClosing(PlanOutputSchema.parse({ assessment: assess('flat'), parent: { mode: 'assemble' }, children: [task('a')] }))).toEqual({ mode: 'assemble' })
    expect(resolvedClosing(PlanOutputSchema.parse({ assessment: assess('single'), role: 'implementer' }))).toBeNull()
  })

  it('a child is identified by its key, falling back to its title for legacy plans', () => {
    expect(planChildKey({ key: 'k', title: 'T' })).toBe('k')
    expect(planChildKey({ title: 'T' })).toBe('T')
  })
})
