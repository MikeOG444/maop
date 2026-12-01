/**
 * The owner's progress view: for every task, what is happening, why it is
 * waiting, and what will move it; for every PRD, what needs the owner and
 * where the verified results are. Pure reads over the store plus the pool's
 * last decision — the dashboard Board, the PRD view and the workflow map all
 * read this, so they can never disagree about why work is waiting.
 */
import {
  DEP_SATISFIED_STATES,
  explainWaiting,
  workerClaimant,
  workTree,
  type ClaimCandidate,
  type Decision,
  type MaopConfig,
  type Store,
  type Task,
  type TaskState,
  type WorkTreeNode,
} from '@maop/core'
import type { PoolStatus, WorkerPool } from './pool.ts'
import { roleApprovalOf } from './role-approvals.ts'

/**
 * Why a task is where it is, in the owner's words.
 * - running: an agent holds a claim (planning, executing or verifying)
 * - prerequisite: waiting for named prerequisites to be verified
 * - children: a parent waiting for its child work to be verified
 * - capacity: claimable, waiting for a free worker
 * - configuration: no worker the system has or could start can take it
 * - pool: the worker pool itself is blocked
 * - owner: waiting for the owner (a decision or an acknowledgment)
 * - handoff: the task record is incomplete and cannot be claimed
 * - blocked: stopped with a recorded reason
 * - retry: waiting out a retry backoff
 * - draft: held in intake, not released
 * - queued: accepted and being routed
 * - review: verified, being presented
 * - done / ended: terminal
 */
export type StatusKind =
  | 'running' | 'prerequisite' | 'children' | 'capacity' | 'configuration' | 'pool' | 'owner'
  | 'handoff' | 'blocked' | 'retry' | 'draft' | 'queued' | 'review' | 'done' | 'ended'

export interface TaskRef {
  id: string
  title: string
  state: TaskState
}

export interface Prerequisite extends TaskRef {
  /** True once the prerequisite is verified (it no longer holds this task). */
  satisfied: boolean
}

export interface OwnerAction {
  kind: 'decision' | 'ack'
  /** The decision id (decision) or the task id (ack). */
  id: string
  title: string
}

export interface TaskStatus {
  kind: StatusKind
  /** Short plain label: "Waiting on prerequisites", "Awaiting your acknowledgment". */
  label: string
  /** The specific reason, when known. */
  reason: string | null
  /** What will unblock it, or what to do next, when known. */
  next: string | null
  /** The step an agent is on (plan / execute / verify), or the step the task waits to start. */
  step: string | null
  /** The named tasks this one is waiting on (unverified prerequisites or children). */
  waitingOn: TaskRef[]
  ownerAction: OwnerAction | null
}

export interface ProgressNode extends Omit<WorkTreeNode, 'children'> {
  requiresAck: boolean
  status: TaskStatus
  /** Every prerequisite by name, satisfied or not (arrows on the map). */
  prerequisites: Prerequisite[]
  children: ProgressNode[]
}

export interface NeedsYouItem {
  kind: 'decision' | 'ack'
  /** Decision id, or task id for an acknowledgment. */
  id: string
  title: string
  label: string
  description: string | null
  task: TaskRef | null
  prd: { id: string; title: string } | null
  createdAt: string
}

/** A pool problem that keeps waiting work from starting, in the owner's words. */
export interface PoolProblem {
  kind: 'pool' | 'configuration'
  message: string
  next: string | null
  /** Tasks the problem holds, by name. */
  tasks: TaskRef[]
}

export interface Deliverable {
  taskId: string
  title: string
  /** verified: an exact version passed; pending: not yet; unavailable: the verified version was purged. */
  status: 'verified' | 'pending' | 'unavailable'
  state: TaskState
  deliveryId: string | null
  verificationId: string | null
  attempt: number | null
  revision: number | null
  kind: string | null
  summary: string | null
  /** Inline text content (truncated for previews), when the delivery has it. */
  preview: string | null
  previewTruncated: boolean
  repo: string | null
  branch: string | null
  commit: string | null
  contentSha256: string | null
  href: string | null
}

export interface PrdProgress {
  root: ProgressNode
  counts: { total: number; running: number; waiting: number; needsYou: number; blocked: number; verified: number; done: number }
  needsYou: NeedsYouItem[]
  /** The combined result of the PRD (the root's own verified delivery). */
  combined: Deliverable
  /** The executable work's verified outputs. */
  deliverables: Deliverable[]
  pool: PoolProblem | null
}

const PREVIEW_CHARS = 4000
const TERMINAL: readonly TaskState[] = ['done', 'failed', 'canceled', 'superseded']
const isAck = (t: Pick<Task, 'state' | 'requiresAck'>) => t.state === 'presented' && t.requiresAck

const names = (refs: { title: string }[]) => {
  const quoted = refs.map((r) => `'${r.title}'`)
  return quoted.length <= 1 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`
}

/** Everything a status explanation reads once per request, not once per task. */
export class ProgressContext {
  private readonly demand: ReturnType<Store['demandSummary']>
  private readonly online: ReturnType<typeof workerClaimant>[]
  readonly poolStatus: PoolStatus | null
  private readonly unservable = new Map<string, PoolStatus['unservable'][number]>()
  private readonly tasks = new Map<string, Task | undefined>()
  // one request explains a task once, however many views read it
  private readonly items = new Map<string, ClaimCandidate>()
  private readonly statuses = new Map<string, TaskStatus>()
  private readonly prds = new Map<string, { id: string; title: string } | null>()

  constructor(
    readonly store: Store,
    readonly config: MaopConfig,
    pool?: WorkerPool
  ) {
    this.demand = store.demandSummary()
    this.online = store
      .listWorkers()
      .filter((w) => w.status === 'online')
      .map((w) => workerClaimant(w, config.allowSelfVerify))
    this.poolStatus = pool ? pool.status() : null
    for (const u of this.poolStatus?.unservable ?? []) this.unservable.set(u.taskId, u)
    for (const i of this.demand.items) if (!this.items.has(i.taskId)) this.items.set(i.taskId, i)
  }

  task(id: string): Task | undefined {
    if (!this.tasks.has(id)) this.tasks.set(id, this.store.getTask(id))
    return this.tasks.get(id)
  }

  item(taskId: string): ClaimCandidate | undefined {
    return this.items.get(taskId)
  }

  /** The PRD (root) a task belongs to. */
  prdOf(task: Task): { id: string; title: string } | null {
    if (this.prds.has(task.id)) return this.prds.get(task.id)!
    const root = task.parentId ? this.store.rootOf(task.id) : task
    const prd = root.id === task.id && !task.parentId && !this.isPrd(task) ? null : { id: root.id, title: root.title }
    this.prds.set(task.id, prd)
    return prd
  }

  /** A root counts as a PRD when it grew a tree, is being planned, or was intaken from a document. */
  isPrd(task: Task): boolean {
    if (task.parentId) return false
    if (task.state === 'planning' || task.context.some((c) => c.startsWith('doc:'))) return true
    return this.store.listTasks({ parentId: task.id, limit: 1 }).length > 0
  }

  explain(task: Task): TaskStatus {
    const hit = this.statuses.get(task.id)
    if (hit) return hit
    const s = this.explainUncached(task)
    this.statuses.set(task.id, s)
    return s
  }

  private pendingRoleApprovals: Decision[] | null = null

  /** The pending role approval this task's next step waits on, if any. */
  private roleApprovalFor(task: Task): Decision | undefined {
    this.pendingRoleApprovals ??= this.store.listDecisions({ status: 'pending', limit: 1000 }).filter((d) => roleApprovalOf(d))
    if (this.pendingRoleApprovals.length === 0) return undefined
    const needs =
      task.state === 'planning' ? 'planner' : task.state === 'delivered' ? task.verifyRole : task.state === 'tasked' || task.state === 'ready' ? task.role : undefined
    return needs ? this.pendingRoleApprovals.find((d) => roleApprovalOf(d)!.role === needs) : undefined
  }

  private explainUncached(task: Task, decisions?: Decision[]): TaskStatus {
    const status = (kind: StatusKind, label: string, extra: Partial<TaskStatus> = {}): TaskStatus => ({
      kind, label, reason: null, next: null, step: null, waitingOn: [], ownerAction: null, ...extra,
    })
    const pending = decisions ?? this.store.listDecisions({ taskId: task.id, status: 'pending' })

    switch (task.state) {
      case 'done':
        return status('done', 'Done')
      case 'canceled':
      case 'superseded':
        return status('ended', task.state === 'canceled' ? 'Canceled' : 'Superseded', { reason: task.blockedReason })
      case 'failed':
        return status('ended', 'Failed', {
          reason: task.blockedReason,
          next: `Inspect its history, then revise or replan it (maop task revise ${task.id})`,
        })
    }

    if (isAck(task)) {
      return status('owner', 'Awaiting your acknowledgment', {
        reason: 'The result passed verification and was presented; it closes when you acknowledge it.',
        next: 'Review the verified result and acknowledge it',
        ownerAction: { kind: 'ack', id: task.id, title: task.title },
      })
    }
    const roleQuestion = this.roleApprovalFor(task)
    if (roleQuestion) {
      return status('owner', 'Waiting for your decision', {
        reason: roleQuestion.title,
        next: 'Approve or deny it in the decision inbox',
        ownerAction: { kind: 'decision', id: roleQuestion.id, title: roleQuestion.title },
      })
    }
    if (pending.length > 0 || task.state === 'awaiting_approval') {
      const d = pending[0]
      return status('owner', 'Waiting for your decision', {
        reason: d ? d.title : 'An approval was requested',
        next: 'Approve or deny it in the decision inbox',
        ownerAction: d ? { kind: 'decision', id: d.id, title: d.title } : null,
      })
    }

    const gaps = this.store.handoffGaps(task)
    if (gaps.length > 0 && (task.state === 'intake' || task.state === 'tasked' || task.state === 'ready' || task.state === 'planning')) {
      return status('handoff', 'Handoff incomplete', {
        reason: gaps.map((g) => g.message).join('; '),
        next: `${gaps[0]!.resolver}: ${gaps[0]!.nextAction}`,
      })
    }
    if (task.state === 'intake') {
      return status('draft', 'Draft — not released', { next: `Release it when it is ready (maop task release ${task.id}, or Release in the dashboard)` })
    }
    if (task.state === 'blocked') {
      return status('blocked', 'Blocked', {
        reason: task.blockedReason,
        next: task.blockedReason?.includes('maop ') ? null : `Inspect its history; then revise or replan it (maop task replan ${task.id})`,
      })
    }

    const active = this.store.listClaims(task.id).find((c) => c.status === 'active')
    if (active) {
      const label = active.step === 'verify' ? 'Verifying' : active.role === 'planner' ? 'Planning' : 'Running'
      return status('running', label, { step: active.role === 'planner' ? 'plan' : active.step, reason: `${active.agentId} as ${active.role}` })
    }
    if (task.state === 'verified' || task.state === 'presented') {
      return status('review', 'Verified — being presented')
    }
    if (task.state === 'executing' || task.state === 'verifying') {
      return status('running', task.state === 'verifying' ? 'Verifying' : 'Running', {
        step: task.state === 'verifying' ? 'verify' : 'execute',
        reason: 'Its last claim ended; the orchestrator is recovering it',
      })
    }

    const unverified = task.deps
      .map((d) => this.task(d))
      .filter((d): d is Task => d !== undefined && !DEP_SATISFIED_STATES.includes(d.state))
      .map((d) => ({ id: d.id, title: d.title, state: d.state }))
    const isParent = Boolean(task.closing)
    if (task.state === 'tasked' || task.state === 'ready') {
      if (unverified.length > 0) {
        const children = isParent ? unverified.filter((u) => this.task(u.id)?.parentId === task.id) : []
        if (children.length > 0 && children.length === unverified.length) {
          const all = task.deps.filter((d) => this.task(d)?.parentId === task.id).length
          return status('children', 'Waiting on child work', {
            reason: `${all - children.length} of ${all} child tasks verified`,
            next: `Closes ${task.closing === 'assemble' ? 'by assembly' : 'by combination'} when ${names(children)} ${children.length === 1 ? 'is' : 'are'} verified`,
            waitingOn: children,
            step: 'execute',
          })
        }
        return status('prerequisite', unverified.length === 1 ? 'Waiting on a prerequisite' : 'Waiting on prerequisites', {
          reason: `Waiting on ${names(unverified)}`,
          next: `Starts when ${names(unverified)} ${unverified.length === 1 ? 'is' : 'are'} verified`,
          waitingOn: unverified,
          step: 'execute',
        })
      }
      if (task.state === 'tasked') return status('queued', 'Being routed', { step: 'execute' })
    }

    if (task.runAfter && task.runAfter > new Date().toISOString()) {
      return status('retry', 'Retrying soon', { reason: `Next attempt after ${task.runAfter}`, step: task.state === 'delivered' ? 'verify' : 'execute' })
    }

    const item = this.item(task.id)
    const step = task.state === 'delivered' ? 'verify' : task.state === 'planning' ? 'plan' : 'execute'
    if (!item) {
      if (task.state === 'ready' && !task.role) return status('configuration', 'No role to run it', { step, next: `Give it a role (maop task revise ${task.id})` })
      return status('queued', task.state === 'delivered' ? 'Delivered — waiting for verification' : 'Queued', { step })
    }

    const unservable = this.unservable.get(task.id)
    if (unservable) {
      return status('configuration', 'Blocked by configuration', {
        step,
        reason: unservable.missing,
        next: 'Change the pool or worker configuration so a worker runs this role and project, then restart the orchestrator',
      })
    }
    const pool = this.poolStatus
    if (pool?.enabled && pool.blocked) {
      return status('pool', 'Worker pool blocked', {
        step,
        reason: pool.blocked,
        next:
          pool.blockedKind === 'crash' && pool.nextProbeAt
            ? `The pool tries a probe worker at ${pool.nextProbeAt}; fix the cause to recover sooner`
            : 'Fix the pool configuration, then restart the orchestrator',
      })
    }
    const stale = explainWaiting(item, this.online)
    if (stale) {
      return status('configuration', 'Blocked by configuration', {
        step,
        reason: `${stale.message}: ${stale.workers.join(', ')}`,
        next: 'Restart or upgrade those workers',
      })
    }
    if (pool?.enabled) {
      const running = pool.managed.length
      return status('capacity', 'Waiting for a worker', {
        step,
        reason: `${running} of ${pool.maxWorkers} pool workers running`,
        next: running >= pool.maxWorkers ? 'Starts when a running worker finishes' : 'The pool is starting a worker for it',
      })
    }
    return status('capacity', 'Waiting for a worker', {
      step,
      reason: `No idle worker runs role ${item.role}`,
      next: `Start one: npm run maop -- worker --roles ${item.role}`,
    })
  }

  prerequisites(task: Pick<Task, 'deps'>): Prerequisite[] {
    return task.deps.map((id) => {
      const d = this.task(id)
      return d
        ? { id, title: d.title, state: d.state, satisfied: DEP_SATISFIED_STATES.includes(d.state) }
        : { id, title: '(missing task)', state: 'canceled' as TaskState, satisfied: false }
    })
  }

  /** Pending decisions and required acknowledgments, newest last, optionally within one PRD. */
  needsYou(rootId?: string): NeedsYouItem[] {
    const inTree = rootId ? new Set([rootId, ...this.store.descendants(rootId).map((t) => t.id)]) : null
    const items: NeedsYouItem[] = []
    for (const d of this.store.listDecisions({ status: 'pending', limit: 1000 })) {
      // a role approval is global; it belongs to a PRD whose work waits for it
      const roleWait = roleApprovalOf(d)?.waiting.map((w) => w.id).filter((id) => !inTree || inTree.has(id)) ?? []
      if (inTree && (!d.taskId || !inTree.has(d.taskId)) && roleWait.length === 0) continue
      const task = d.taskId ? this.task(d.taskId) : roleWait.length ? this.task(roleWait[0]!) : undefined
      items.push({
        kind: 'decision',
        id: d.id,
        title: d.title,
        label: 'Waiting for your decision',
        description: d.description || null,
        task: task ? { id: task.id, title: task.title, state: task.state } : null,
        prd: task ? this.prdOf(task) : null,
        createdAt: d.createdAt,
      })
    }
    for (const t of this.store.listTasks({ state: 'presented', limit: 2000 })) {
      if (!t.requiresAck || (inTree && !inTree.has(t.id))) continue
      items.push({
        kind: 'ack',
        id: t.id,
        title: t.title,
        label: 'Awaiting your acknowledgment',
        description: null,
        task: { id: t.id, title: t.title, state: t.state },
        prd: this.prdOf(t),
        createdAt: t.updatedAt,
      })
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  /** The pool problem holding waiting work, if any (null when the pool is healthy or absent). */
  poolProblem(scope?: Set<string>): PoolProblem | null {
    const pool = this.poolStatus
    if (!pool?.enabled) return null
    const ref = (id: string): TaskRef | null => {
      const t = this.task(id)
      return t ? { id: t.id, title: t.title, state: t.state } : null
    }
    if (pool.blocked) {
      const held = this.demand.items.map((i) => i.taskId).filter((id) => !scope || scope.has(id))
      if (scope && held.length === 0) return null
      return {
        kind: 'pool',
        message: `Worker pool blocked: ${pool.blocked}`,
        next:
          pool.blockedKind === 'crash' && pool.nextProbeAt
            ? `The pool tries a probe worker at ${pool.nextProbeAt}; fix the cause to recover sooner`
            : 'Fix the pool configuration, then restart the orchestrator',
        tasks: [...new Set(held)].map(ref).filter((r): r is TaskRef => r !== null),
      }
    }
    const unservable = pool.unservable.filter((u) => !scope || scope.has(u.taskId))
    if (unservable.length) {
      return {
        kind: 'configuration',
        message: `Waiting work no worker can take: ${[...new Set(unservable.map((u) => u.missing))].join('; ')}`,
        next: 'Change the pool or worker configuration so a worker runs these roles and projects, then restart the orchestrator',
        tasks: unservable.map((u) => ref(u.taskId)).filter((r): r is TaskRef => r !== null),
      }
    }
    return null
  }

  deliverable(task: Task): Deliverable {
    const pass = this.store.listVerifications(task.id).filter((v) => v.verdict === 'pass' && v.deliveryId).at(-1)
    const base: Deliverable = {
      taskId: task.id, title: task.title, status: 'pending', state: task.state,
      deliveryId: null, verificationId: null, attempt: null, revision: null, kind: null, summary: null,
      preview: null, previewTruncated: false, repo: null, branch: null, commit: null, contentSha256: null, href: null,
    }
    if (!pass) return base
    const d = this.store.getDelivery(pass.deliveryId!)
    if (!d) return { ...base, status: 'unavailable', deliveryId: pass.deliveryId, verificationId: pass.id }
    const content = d.artifact.content ?? null
    return {
      ...base,
      status: 'verified',
      deliveryId: d.id,
      verificationId: pass.id,
      attempt: d.attempt,
      revision: d.revision,
      kind: d.artifact.kind,
      summary: d.artifact.summary,
      preview: content === null ? null : content.slice(0, PREVIEW_CHARS),
      previewTruncated: content !== null && content.length > PREVIEW_CHARS,
      repo: d.artifact.repo ?? null,
      branch: d.artifact.branch ?? null,
      commit: d.artifact.commit ?? pass.subject?.commit ?? null,
      contentSha256: pass.subject?.contentSha256 ?? null,
      href: `/api/deliveries/${d.id}`,
    }
  }
}

const WAITING: readonly StatusKind[] = ['prerequisite', 'children', 'capacity', 'queued', 'retry', 'review']
const PROBLEM: readonly StatusKind[] = ['blocked', 'configuration', 'pool', 'handoff']

/**
 * How a PRD's work stands, counted one way for the Board card and the PRD
 * page alike. `below` is every task under the root; the root's own status
 * counts toward needs-you (its acknowledgment or decision is the owner's too).
 */
export function tally(below: { status: TaskStatus; state: TaskState }[], root: { status: TaskStatus }) {
  return {
    total: below.length,
    running: below.filter((n) => n.status.kind === 'running').length,
    waiting: below.filter((n) => WAITING.includes(n.status.kind)).length,
    needsYou: below.filter((n) => n.status.kind === 'owner').length + (root.status.kind === 'owner' ? 1 : 0),
    blocked: below.filter((n) => PROBLEM.includes(n.status.kind) || n.state === 'failed').length,
    verified: below.filter((n) => DEP_SATISFIED_STATES.includes(n.state)).length,
    done: below.filter((n) => n.state === 'done').length,
  }
}

/** Annotate a work tree with each task's status and named prerequisites. */
export function progressTree(ctx: ProgressContext, node: WorkTreeNode): ProgressNode {
  const task = ctx.task(node.task.id)!
  return {
    ...node,
    requiresAck: task.requiresAck,
    status: ctx.explain(task),
    prerequisites: ctx.prerequisites(task),
    children: node.children.map((c) => progressTree(ctx, c)),
  }
}

export function prdProgress(ctx: ProgressContext, rootId: string): PrdProgress {
  const root = progressTree(ctx, workTree(ctx.store, rootId))
  const all: ProgressNode[] = []
  const walk = (n: ProgressNode) => {
    all.push(n)
    n.children.forEach(walk)
  }
  walk(root)
  const below = all.filter((n) => n !== root)
  const counts = tally(below.map((n) => ({ status: n.status, state: n.task.state })), root)
  // The expected deliverables are the executable work; briefs combine them.
  const leaves = below.filter((n) => n.task.kind === 'task')
  return {
    root,
    counts,
    needsYou: ctx.needsYou(rootId),
    combined: ctx.deliverable(ctx.task(rootId)!),
    deliverables: leaves.map((n) => ctx.deliverable(ctx.task(n.task.id)!)),
    pool: ctx.poolProblem(new Set(all.map((n) => n.task.id))),
  }
}

/** Every PRD for the Board, with how its work stands. */
export function listPrds(ctx: ProgressContext) {
  // roots only, newest first: a long history never pushes a new PRD out of the list
  const roots = ctx.store.listTasks({ rootsOnly: true, newestFirst: true, limit: 2000 }).filter((t) => ctx.isPrd(t)).reverse()
  return roots.map((t) => {
    const kids = ctx.store.descendants(t.id)
    const status = ctx.explain(t)
    const counts = tally(kids.map((k) => ({ status: ctx.explain(k), state: k.state })), { status })
    return {
      id: t.id,
      title: t.title,
      state: t.state,
      project: t.project,
      createdAt: t.createdAt,
      status,
      descendants: kids.length,
      verified: counts.verified,
      running: counts.running,
      waiting: counts.waiting,
      blocked: counts.blocked,
      needsYou: counts.needsYou,
      result: t.state === 'verified' || t.state === 'presented' || t.state === 'done' ? 'verified' : TERMINAL.includes(t.state) ? 'ended' : 'pending',
    }
  })
}
