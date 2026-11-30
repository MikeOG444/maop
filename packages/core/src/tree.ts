/**
 * The work tree as one readable structure: the dashboard workflow map, the
 * demos and `GET /api/tasks/:id/tree` all read it. Pure reads over the store.
 */
import type { Store } from './store.ts'
import { DEP_SATISFIED_STATES, TASK_STATES, type PlanRecord, type Task, type TaskState } from './types.ts'

export interface WorkTreeNode {
  task: Pick<Task, 'id' | 'title' | 'state' | 'closing' | 'project' | 'deps' | 'blockedReason' | 'planKey'> & {
    role: string | null
    depth: number
    /** root: the intake task; brief: planned again (role-less or a parent); task: executable. */
    kind: 'root' | 'brief' | 'task'
  }
  plan: Pick<PlanRecord, 'size' | 'rationale' | 'status' | 'stopReason'> | null
  /** Prerequisites not yet verified. */
  waitingOn: { id: string; title: string; state: TaskState }[]
  pendingDecisions: { id: string; title: string }[]
  /** Handoff gaps keeping this task unclaimable. */
  handoffGaps: string[]
  /** The exact version that passed verification, when one has. */
  verified: { deliveryId: string; verificationId: string; href: string } | null
  children: WorkTreeNode[]
}

export function workTree(store: Store, rootId: string): WorkTreeNode {
  const build = (task: Task, seen: Set<string>): WorkTreeNode => {
    seen.add(task.id)
    const kids = store
      .listTasks({ parentId: task.id, limit: 2000 })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .filter((k) => !seen.has(k.id))
    const plan = store.listPlans(task.id).at(-1)
    const pass = store.listVerifications(task.id).filter((v) => v.verdict === 'pass' && v.deliveryId).at(-1)
    return {
      task: {
        id: task.id,
        title: task.title,
        state: task.state,
        role: task.role ?? null,
        closing: task.closing,
        project: task.project,
        deps: task.deps,
        blockedReason: task.blockedReason,
        planKey: task.planKey,
        depth: store.depthOf(task),
        kind: !task.parentId ? 'root' : task.closing || !task.role || kids.length ? 'brief' : 'task',
      },
      plan: plan ? { size: plan.size, rationale: plan.rationale, status: plan.status, stopReason: plan.stopReason } : null,
      waitingOn: task.deps
        .map((d) => store.getTask(d))
        .filter((d): d is Task => d !== undefined && !DEP_SATISFIED_STATES.includes(d.state))
        .map((d) => ({ id: d.id, title: d.title, state: d.state })),
      pendingDecisions: store.listDecisions({ taskId: task.id, status: 'pending' }).map((d) => ({ id: d.id, title: d.title })),
      handoffGaps: store.handoffGaps(task).map((g) => g.message),
      verified: pass ? { deliveryId: pass.deliveryId!, verificationId: pass.id, href: `/api/deliveries/${pass.deliveryId}` } : null,
      children: kids.map((k) => build(k, seen)),
    }
  }
  const root = store.getTask(rootId)
  if (!root) throw new Error(`no task ${rootId}`)
  return build(root, new Set())
}

/** Roots that grew a tree (or are being planned), with how their descendants stand. */
export function listTrees(store: Store): { id: string; title: string; state: TaskState; project: string; descendants: number; counts: Record<TaskState, number> }[] {
  return store
    .listTasks({ limit: 2000 })
    .filter((t) => !t.parentId)
    .map((t) => ({ t, kids: store.descendants(t.id) }))
    .filter(({ t, kids }) => kids.length > 0 || t.state === 'planning')
    .map(({ t, kids }) => {
      const counts = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number>
      for (const k of kids) counts[k.state] += 1
      return { id: t.id, title: t.title, state: t.state, project: t.project, descendants: kids.length, counts }
    })
}
