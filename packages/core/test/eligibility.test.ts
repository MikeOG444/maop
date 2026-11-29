import { describe, expect, it } from 'vitest'
import { claimEligibility, explainWaiting, VERSION_UNREPORTED, type ClaimCandidate, type Claimant } from '../src/index.ts'

const job: ClaimCandidate = { taskId: 't_1', project: 'p', step: 'execute', role: 'implementer', deliveredBy: null, pinnedVersion: 'v-approved' }
const who = (partial: Partial<Claimant>): Claimant => ({ agentId: 'agent:w', roles: ['implementer'], projects: ['p'], ...partial })

describe('a worker that cannot report the approved version', () => {
  it.each([
    ['reports no versions at all (an older harness)', who({})],
    ['reports versions, but none for this role', who({ roleVersions: { verifier: 'x' } })],
  ])('is ineligible, with its own reason, when it %s', (_why, w) => {
    expect(claimEligibility(job, w)).toEqual(expect.objectContaining({ ok: false, reason: 'version_unreported' }))
  })

  it('is told apart from a worker that reports a different version', () => {
    expect(claimEligibility(job, who({ roleVersions: { implementer: 'v-old' } }))).toEqual(
      expect.objectContaining({ ok: false, reason: 'pin' })
    )
  })

  it('does not matter for an unpinned role', () => {
    expect(claimEligibility({ ...job, pinnedVersion: null }, who({})).ok).toBe(true)
  })
})

describe('explainWaiting', () => {
  it('names the workers that need a restart or upgrade when that is what blocks the job', () => {
    expect(explainWaiting(job, [who({ agentId: 'agent:old' })])).toEqual({
      message: VERSION_UNREPORTED,
      workers: ['agent:old'],
    })
    expect(VERSION_UNREPORTED).toBe('Worker needs restart or upgrade to report its role version')
  })

  it('says nothing while another online worker can take the job', () => {
    expect(explainWaiting(job, [who({ agentId: 'agent:old' }), who({ agentId: 'agent:new', roleVersions: { implementer: 'v-approved' } })])).toBeNull()
  })

  it('says nothing when the blocker is something else', () => {
    expect(explainWaiting(job, [who({ roles: ['verifier'] })])).toBeNull()
    expect(explainWaiting(job, [])).toBeNull()
  })
})
