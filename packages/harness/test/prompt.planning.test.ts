import { describe, expect, it } from 'vitest'
import type { Assignment, PinnedRole } from '@maop/core'
import { buildPrompt } from '../src/prompt.ts'

const role = { config: { name: 'planner' }, version: 'abcdef123456', dir: '' } as unknown as PinnedRole

function assignment(claimRole: string): Assignment {
  return {
    claim: { step: 'execute', role: claimRole, attempt: 1 },
    task: {
      id: 't_1', project: 'default', revision: 1, title: 'PRD', outcome: 'O', owner: 'human:mike',
      acceptanceCriteria: [], scope: {}, context: ['doc:/tmp/prd.md'], maxAttempts: 3, deps: [],
    },
    checkpoint: null,
    approvals: [],
  } as unknown as Assignment
}

const availableRoles = [{ name: 'tech-writer', description: 'Writes docs' }]

describe('planner handoff', () => {
  it('tells the planner the child fields, how to express dependencies, and which roles exist', () => {
    const prompt = buildPrompt(assignment('planner'), role, { availableRoles })
    for (const needle of ['dependsOn', '"key"', 'acceptanceCriteria', 'owner', '"parent"', 'tech-writer: Writes docs']) {
      expect(prompt).toContain(needle)
    }
  })

  it('adds no planning contract to other roles', () => {
    expect(buildPrompt(assignment('implementer'), role, { availableRoles })).not.toContain('dependsOn')
  })
})

describe('handoff in the prompt', () => {
  const withCriteria = (claimRole: string, step: 'execute' | 'verify') => {
    const a = assignment(claimRole)
    ;(a.claim as { step: string }).step = step
    ;(a.task as { acceptanceCriteria: unknown }).acceptanceCriteria = [
      { id: 'PRD-1', text: 'At most 300 words', source: 'doc:/p.md@sha256:x#L3' },
      { id: 'AC-2', text: 'Links resolve', source: null },
    ]
    return a
  }

  it('lists each criterion with its id, and never tells a worker to proceed without criteria', () => {
    const prompt = buildPrompt(withCriteria('implementer', 'execute'), role)
    expect(prompt).toContain('[PRD-1] At most 300 words')
    expect(prompt).toContain('[AC-2] Links resolve')
    expect(buildPrompt(assignment('implementer'), role)).not.toMatch(/deliver against the outcome/i)
  })

  it('tells the verifier to report one result per recorded id and never invent criteria', () => {
    const prompt = buildPrompt(withCriteria('verifier', 'verify'), role)
    expect(prompt).toContain('exactly one result per criterion id')
    expect(prompt).toMatch(/do not add, rename, or drop criteria/i)
  })

  it('gives the planner the required child fields and the PRD criteria it may reference', () => {
    const prompt = buildPrompt(withCriteria('planner', 'execute'), role, { availableRoles })
    for (const needle of ['deliverable', 'scope', '{ "ref": "PRD-1" }']) expect(prompt).toContain(needle)
  })
})

describe('oversized planning contract', () => {
  const budget = (depth: number) => ({ depth, maxDepth: 3, tasksUsed: 5, maxTasksPerIntake: 40 })
  it('covers sizing, kinds, closing, requirements, and blockers and decisions', () => {
    const prompt = buildPrompt(assignment('planner'), role, { availableRoles, planningBudget: budget(0) })
    for (const needle of ['assessment', '"single"', '"flat"', '"oversized"', '"kind"', '"brief"', '"parent"', '"assemble"', '"combine"', 'requirements', '"key"']) {
      expect(prompt).toContain(needle)
    }
    expect(prompt).toContain('Document length alone never decides size')
    expect(prompt).toContain('missing source material: return status "blocked"')
    expect(prompt).toContain('a choice only the owner can make: return status "awaiting_approval"')
    expect(prompt).toContain('planning level 1 of 3')
    expect(prompt).toContain('35 more briefs and tasks')
    expect(prompt).not.toContain('You may not create briefs at this depth')
  })
  it('forbids briefs at the last planning level', () => {
    expect(buildPrompt(assignment('planner'), role, { availableRoles, planningBudget: budget(2) })).toContain('You may not create briefs at this depth')
  })
  it('shows why an earlier plan was rejected or stopped', () => {
    const prompt = buildPrompt(assignment('planner'), role, { availableRoles, planFeedback: ['plan rejected, handoff incomplete for \'A\': scope'] })
    expect(prompt).toContain("plan rejected, handoff incomplete for 'A': scope")
  })
})

describe('verifying a parent', () => {
  it("checks the result against the parent's own criteria and the original source", () => {
    const a = assignment('verifier')
    ;(a.claim as { step: string }).step = 'verify'
    const prompt = buildPrompt(a, role, { isParent: true })
    expect(prompt).toContain("Check this result against THIS task's own acceptance criteria and the original source (context doc: references), not the children's criteria.")
    expect(prompt).toContain('doc:/tmp/prd.md')
  })
})

it('tells the planner what an assembled result contains and that executed parents state a deliverable', () => {
  const prompt = buildPrompt(assignment('planner'), role, { availableRoles })
  expect(prompt).toContain("The assembled result is each verified child's content, in plan order, under its title")
  expect(prompt).toContain('"deliverable": "<the expected artifact>"')
})
