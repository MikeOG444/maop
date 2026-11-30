/**
 * Role approvals in the decision inbox.
 *
 * A pinned role whose files changed (a new content-hash version) is not
 * dispatched until the owner approves the new version (authority.md: the pin
 * gate). That approval is the owner's to give, so it MUST be visible where the
 * owner looks — Needs you / Decisions — not only as a note on a held task.
 *
 * Each pass:
 *   1. a role whose current version differs from its pin, with work waiting
 *      for it, gets ONE pending decision per (role, current version);
 *   2. an approved decision pins that version (the same effect as
 *      `maop roles pin <role>`), unless the role changed again meanwhile;
 *   3. a pending decision that no longer applies (pinned another way, the
 *      role changed again, or nothing waits any more) is withdrawn.
 * A version the owner denied is not asked about again; its work stays held.
 */
import type { Catalog } from '@maop/catalog'
import { TERMINAL_STATES, type Decision, type Store, type Task } from '@maop/core'

export const ROLE_APPROVAL = 'role_pin'
const ACTOR = 'orchestrator'
const PLANNER = 'planner'

export interface RoleApprovalPayload {
  type: typeof ROLE_APPROVAL
  role: string
  /** The version that will be pinned on approval (the catalog's current one). */
  version: string
  /** The version approved before. */
  pinned: string
  /** Tasks waiting for the role when the question was asked. */
  waiting: { id: string; title: string }[]
}

export function roleApprovalOf(d: Decision): RoleApprovalPayload | null {
  const p = d.payload as Partial<RoleApprovalPayload> | null
  return p?.type === ROLE_APPROVAL && typeof p.role === 'string' && typeof p.version === 'string' ? (p as RoleApprovalPayload) : null
}

/** Unfinished tasks whose next step needs `role`. */
export function tasksWaitingForRole(store: Store, role: string): Task[] {
  const out: Task[] = []
  for (const t of store.listTasks({ limit: 5000 })) {
    if (TERMINAL_STATES.includes(t.state)) continue
    const executes = t.state === 'planning' ? PLANNER : t.role ?? null
    const needsExecute = ['tasked', 'ready', 'planning'].includes(t.state) && executes === role
    const needsVerify = t.state === 'delivered' && t.verifyRole === role
    if (needsExecute || needsVerify) out.push(t)
  }
  return out
}

const short = (v: string) => v.slice(0, 8)

export class RoleApprovals {
  constructor(private readonly store: Store, private readonly catalog: Catalog, private readonly catalogDir?: string) {}

  /** Roles whose current version differs from their approved pin. */
  drifted(): { role: string; current: string; pinned: string; pinnedAt: string | null }[] {
    const out: { role: string; current: string; pinned: string; pinnedAt: string | null }[] = []
    for (const r of this.catalog.listRoles()) {
      const pin = this.store.getRolePin(r.config.name)
      if (pin && pin.version !== r.version) out.push({ role: r.config.name, current: r.version, pinned: pin.version, pinnedAt: pin.approvedAt })
    }
    return out
  }

  /** The pending role-approval decision for `role`, if any. */
  pendingFor(role: string): Decision | undefined {
    return this.store.listDecisions({ status: 'pending', limit: 1000 }).find((d) => roleApprovalOf(d)?.role === role)
  }

  tick(): void {
    const decisions = this.store.listDecisions({ limit: 1000 }).filter((d) => roleApprovalOf(d))

    // 2. apply approvals given since the pin was last set
    for (const d of decisions) {
      if (d.status !== 'approved') continue
      const p = roleApprovalOf(d)!
      const pin = this.store.getRolePin(p.role)
      if (!pin || pin.version === p.version) continue
      if (pin.approvedAt && d.decidedAt && d.decidedAt < pin.approvedAt) continue // superseded by a later pin
      const current = this.catalog.getRole(p.role)?.version
      if (current !== p.version) {
        this.store.appendNote(null, ACTOR, `role ${p.role}: the approved version ${short(p.version)} is no longer the one on disk (now ${current ? short(current) : 'missing'}); asking again`)
        continue
      }
      this.store.pinRole(p.role, p.version, d.decidedBy ?? 'human:unknown')
      this.store.appendNote(null, ACTOR, `role ${p.role} version ${short(p.version)} approved by ${d.decidedBy ?? 'the owner'} (decision ${d.id}); waiting work can run`)
    }

    const drift = new Map(this.drifted().map((x) => [x.role, x]))

    // 3. withdraw questions that no longer apply
    for (const d of this.store.listDecisions({ status: 'pending', limit: 1000 })) {
      const p = roleApprovalOf(d)
      if (!p) continue
      const now = drift.get(p.role)
      const why = !now
        ? 'the role was approved another way (maop roles pin) or its pinned version was restored'
        : now.current !== p.version
          ? 'the role changed again; a new question names the current version'
          : tasksWaitingForRole(this.store, p.role).length === 0
            ? 'no work is waiting for the role any more'
            : null
      if (why) this.store.resolveDecision(d.id, 'denied', ACTOR, `withdrawn: ${why}`)
    }

    // 1. ask, once per (role, version), when work is waiting
    for (const x of drift.values()) {
      const waiting = tasksWaitingForRole(this.store, x.role)
      if (waiting.length === 0) continue
      const asked = this.store
        .listDecisions({ limit: 1000 })
        .some((d) => {
          const p = roleApprovalOf(d)
          // pending, or answered by a person (a withdrawal by MAOP does not count)
          return p?.role === x.role && p.version === x.current && (d.status === 'pending' || (d.status === 'denied' && d.decidedBy !== ACTOR))
        })
      if (asked) continue
      const names = waiting.slice(0, 5).map((t) => `“${t.title}”`).join(', ') + (waiting.length > 5 ? ` and ${waiting.length - 5} more` : '')
      const where = this.catalogDir ? ` See what changed: git -C ${this.catalogDir} log -p -- roles/${x.role}` : ''
      const payload: RoleApprovalPayload = {
        type: ROLE_APPROVAL,
        role: x.role,
        version: x.current,
        pinned: x.pinned,
        waiting: waiting.map((t) => ({ id: t.id, title: t.title })),
      }
      this.store.createDecision({
        taskId: null,
        kind: 'decision',
        title: `Approve the changed ${x.role} role`,
        description:
          `The ${x.role} role's files changed since you approved it (approved version ${short(x.pinned)}, now ${short(x.current)}), ` +
          `so MAOP will not run it until you approve the new version. ${waiting.length} task${waiting.length === 1 ? ' is' : 's are'} waiting: ${names}. ` +
          `Approve to run the current version; deny to keep the work held.${where}`,
        payload,
        requestedBy: ACTOR,
      })
    }
  }
}
