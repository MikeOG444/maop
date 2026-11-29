import type { Step, WorkerInfo } from './types.ts'

/** What the dashboard says when a job waits only on workers that cannot report a pinned role's version. */
export const VERSION_UNREPORTED = 'Worker needs restart or upgrade to report its role version'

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
  | { ok: false; reason: 'role' | 'pin' | 'version_unreported' | 'project' | 'self_verify'; detail: string }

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
    // A worker that reports no version is not assumed to run the approved one.
    if (has === undefined) {
      return { ok: false, reason: 'version_unreported', detail: `reports no version for pinned role ${c.role}` }
    }
    return {
      ok: false,
      reason: 'pin',
      detail: `role ${c.role} is pinned at ${c.pinnedVersion.slice(0, 12)} but this worker runs ${has.slice(0, 12)}`,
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

/**
 * A registered worker as the claim guards see it: the role versions it
 * registered (meta.roleVersions; absent for harnesses that predate reporting)
 * and the projects it serves (meta.projects; absent = unrestricted).
 */
export function workerClaimant(w: WorkerInfo, allowSelfVerify = false): Claimant {
  const versions = w.meta['roleVersions']
  const projects = w.meta['projects']
  return {
    agentId: w.id,
    roles: w.roles,
    roleVersions:
      typeof versions === 'object' && versions !== null && !Array.isArray(versions) && Object.values(versions).every((v) => typeof v === 'string')
        ? (versions as Record<string, string>)
        : undefined,
    projects: Array.isArray(projects) && projects.every((p) => typeof p === 'string') ? (projects as string[]) : undefined,
    allowSelfVerify,
  }
}

/** Pinned roles this worker runs but reports no version for. */
export function unreportedPinnedRoles(w: Claimant, pins: ReadonlyMap<string, string>): string[] {
  return w.roles.filter((r) => pins.has(r) && w.roleVersions?.[r] === undefined)
}

/**
 * Why a claimable job is waiting, when the reason is that every online worker
 * that could otherwise take it cannot report the pinned role's version. Null
 * when some online worker can take the job, or when the blocker is anything
 * else (those are explained elsewhere: the pool's unservable list, capability
 * notes).
 */
export function explainWaiting(
  c: ClaimCandidate,
  online: readonly Claimant[]
): { message: typeof VERSION_UNREPORTED; workers: string[] } | null {
  const verdicts = online.map((w) => ({ w, e: claimEligibility(c, w) }))
  if (verdicts.some((v) => v.e.ok)) return null
  const stale = verdicts.filter((v) => !v.e.ok && v.e.reason === 'version_unreported').map((v) => v.w.agentId)
  return stale.length ? { message: VERSION_UNREPORTED, workers: stale } : null
}
