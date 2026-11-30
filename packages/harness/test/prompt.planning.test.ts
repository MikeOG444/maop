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
    for (const needle of ['dependsOn', '"key"', 'acceptanceCriteria', 'owner', 'plan.role', 'tech-writer: Writes docs']) {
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
