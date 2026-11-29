import type { Step } from './types.ts'

/** One claim the store could hand out right now, as the eligibility rules see it. */
export interface ClaimCandidate {
  taskId: string
  project: string
  step: Step
  /** Role the claim runs as: planner for planning, verifyRole for verify, else the task's role. */
  role: string
  /** For verify: who recorded the latest delivery (null when none or for execute). */
  deliveredBy: string | null
  /** The approved version of `role`, or null when the role is unpinned. */
  pinnedVersion: string | null
}

/** An agent that might take a claim. */
export interface Claimant {
  agentId: string
  roles: readonly string[]
  /** Role name → the version this agent runs. A pinned role it reports no version for is ineligible. */
  roleVersions?: Readonly<Record<string, string>>
  /** Projects the agent serves; undefined means unrestricted. */
  projects?: readonly string[]
  allowSelfVerify?: boolean
}

export type Eligibility =
  | { ok: true; selfVerifyWaived: boolean }
  | { ok: false; reason: 'role' | 'pin' | 'project' | 'self_verify'; detail: string }

/**
 * The claim-time guards (role, pin, project membership, no self-verification;
 * authority.md §3.3 and §4.3, task-records.md §5.2), as one pure function.
 * Store.claimNext applies it to every candidate, and the worker pool applies
 * it to decide which workers can actually take which waiting work, so the two
 * can never disagree about who is eligible.
 */
export function claimEligibility(c: ClaimCandidate, who: Claimant): Eligibility {
  if (!who.roles.includes(c.role)) {
    return { ok: false, reason: 'role', detail: `does not run role ${c.role}` }
  }
  if (c.pinnedVersion != null && who.roleVersions?.[c.role] !== c.pinnedVersion) {
    const has = who.roleVersions?.[c.role]
    return {
      ok: false,
      reason: 'pin',
      detail: `role ${c.role} is pinned at ${c.pinnedVersion.slice(0, 12)} but this worker runs ${has ? has.slice(0, 12) : 'no reported version'}`,
    }
  }
  if (who.projects !== undefined && !who.projects.includes(c.project)) {
    return { ok: false, reason: 'project', detail: `serves ${who.projects.join(', ')}, not project ${c.project}` }
  }
  if (c.step === 'verify' && c.deliveredBy != null && c.deliveredBy === who.agentId) {
    if (!who.allowSelfVerify) return { ok: false, reason: 'self_verify', detail: 'recorded the delivery it would verify' }
    return { ok: true, selfVerifyWaived: true }
  }
  return { ok: true, selfVerifyWaived: false }
}
