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
