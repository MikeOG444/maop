/**
 * Project code delivery, record side (milestone "real project work", phase 2).
 *
 * A task in a registered project with a repository delivers code as a commit
 * on its own branch. The Git work itself (the per-project hub, workspaces,
 * merges, publication) lives in @maop/harness (hub.ts) and runs outside any
 * store transaction; this module is everything that work reads from and
 * writes to the shared record: the pinned base, the verified commits a task
 * builds on, the integration a parent needs, and fenced, idempotent writes
 * that record an integrated delivery, an integration conflict, and the owner's
 * explicit result actions (merge, push, add remote) through decisions and the
 * external_actions outbox.
 *
 * Tasks outside a repository project (legacy projects, inline deliverables,
 * or a scope.repo that is not the project's path) are untouched by all of it.
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { newId, nowIso } from './ids.ts'
import type { Project } from './registry.ts'
import type { Store } from './store.ts'
import {
  type ArtifactLink,
  type Decision,
  type Delivery,
  DEP_SATISFIED_STATES,
  EVENT,
  type ExternalAction,
  type Task,
  type VerificationRecord,
} from './types.ts'

/** The deliverer recorded on MAOP-built parent deliveries (same as store.ts ASSEMBLER). */
const ASSEMBLER = 'maop:assembler'
/** The actor of the integration loop's own record writes. */
export const INTEGRATOR = 'maop:integrator'
/** blockedReason prefix of a parent whose children's verified commits conflict. */
export const INTEGRATION_CONFLICT = 'Integration conflict:'
/** blockedReason prefix of a task whose prerequisites' verified commits conflict. */
export const PREREQUISITE_CONFLICT = 'Prerequisite conflict:'
/** Outbox kinds of project results. publish is automatic; the others are owner actions behind a decision. */
export const RESULT_ACTION = {
  PUBLISH: 'maop.publish',
  MERGE: 'maop.merge',
  PUSH: 'maop.push',
  REMOTE: 'maop.remote',
} as const
export const RESULT_ACTION_KINDS: readonly string[] = Object.values(RESULT_ACTION)
/** Automatic re-publication after a failed attempt: 1 min, doubling, capped at 1 h, at most 10 attempts. */
export const PUBLISH_RETRY = { firstDelayMs: 60_000, maxDelayMs: 60 * 60_000, maxAttempts: 10 } as const
export type OwnerResultAction = 'merge' | 'push' | 'remote'

/** The commit (and branch, when known) a tree's code work starts from. */
export interface BaseRef {
  branch: string | null
  commit: string
}

/** A task's verified delivery: the delivery its latest passing verification checked. */
export interface VerifiedDelivery {
  delivery: Delivery
  verification: VerificationRecord
}

/** A verified commit another task builds on. */
export interface VerifiedCommit {
  taskId: string
  title: string
  deliveryId: string
  commit: string
}

/** One child's part in a parent's integration, in plan order. */
export interface IntegrationPart {
  taskId: string
  title: string
  deliveryId: string
  verificationId: string
  kind: string
  commit: string | null
  summary: string
  content: string | null
}

/** What integrating a parent means right now; `key` changes whenever any input does. */
export interface IntegrationPlan {
  parent: Task
  project: Project
  base: BaseRef | null
  parts: IntegrationPart[]
  links: ArtifactLink[]
  key: string
}

/** A verified root result that has not been published into its project repository yet. */
export interface PublishCandidate {
  root: Task
  project: Project
  verified: VerifiedDelivery
  commit: string
  key: string
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

const names = (refs: { title: string }[]) => {
  const q = refs.map((r) => `'${r.title}'`)
  return q.length <= 1 ? q.join('') : `${q.slice(0, -1).join(', ')} and ${q.at(-1)}`
}

export class GitDeliveries {
  constructor(private readonly store: Store) {}

  private event(taskId: string | null, type: string, actor: string, data: Record<string, unknown>): void {
    this.store.db
      .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
      .run(newId('ev'), taskId, type, actor, JSON.stringify(data), nowIso())
  }

  /**
   * The registered project whose repository this task's code work belongs to,
   * or null: no registered project, a project without a repository, or a
   * scope.repo that points somewhere else (that work keeps the plain clone).
   * A scope.repo that is one of the project's earlier paths (recorded before
   * a relink) still belongs to the project — the work continues in the
   * project's current repository — unless another registered project now
   * lives at that path.
   */
  repoProject(task: Pick<Task, 'project' | 'scope'>): Project | null {
    const project = this.store.projects.get(task.project)
    if (!project?.path) return null
    const repo = task.scope.repo
    if (repo && !samePath(repo, project.path) && !this.isFormerPath(project, repo)) return null
    return project
  }

  /** `repo` is a path `project` had before a relink, and no other registered project lives there now. */
  isFormerPath(project: Project, repo: string): boolean {
    if (!this.store.projects.pathHistory(project.id).includes(repo)) return false
    const other = this.store.projects.getByPath(repo)
    return !other || other.id === project.id
  }

  /**
   * The scope.repo a task of `project` should carry now: the project's
   * current path when the recorded one is empty, the current path, or an
   * earlier path of the same project (auto-filled before a relink); otherwise
   * the explicit repository it names, unchanged.
   */
  currentRepo(project: Project, repo: string | undefined): string | undefined {
    if (!project.path) return repo
    if (!repo || samePath(repo, project.path) || this.isFormerPath(project, repo)) return project.path
    return repo
  }

  /** The base pinned on the task's root (scope.baseBranch / scope.baseCommit), or null. */
  base(taskId: string): BaseRef | null {
    const root = this.store.rootOf(taskId)
    const scope = root.scope as Record<string, unknown>
    const commit = str(scope['baseCommit'])
    return commit ? { commit, branch: str(scope['baseBranch']) } : null
  }

  /**
   * Pin `base` on the task's root when the release pinned none (the repo's
   * HEAD at first workspace creation), so every task of the tree starts from
   * the same commit and the record says which one. Returns the effective base:
   * an existing pin always wins. Not a spec revision: no delivery goes stale.
   */
  pinBase(taskId: string, base: BaseRef, actor: string): BaseRef {
    let out = base
    this.store.db.transaction(() => {
      const existing = this.base(taskId)
      if (existing) {
        out = existing
        return
      }
      const root = this.store.rootOf(taskId)
      const scope = { ...(root.scope as Record<string, unknown>), baseCommit: base.commit, ...(base.branch ? { baseBranch: base.branch } : {}) }
      this.store.db.prepare(`UPDATE tasks SET scope = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(scope), nowIso(), root.id)
      this.event(root.id, EVENT.BASE_PINNED, actor, { branch: base.branch, commit: base.commit, source: 'repository HEAD at first workspace', byTask: taskId })
    }).immediate()
    return out
  }

  /** The delivery the task's latest passing verification checked, or null. */
  verifiedDelivery(taskId: string): VerifiedDelivery | null {
    const verification = this.store.listVerifications(taskId).filter((v) => v.verdict === 'pass' && v.deliveryId).at(-1)
    const delivery = verification ? this.store.getDelivery(verification.deliveryId!) : undefined
    return verification && delivery ? { delivery, verification } : null
  }

  /**
   * The verified git commits a task's workspace must contain before its agent
   * starts, in dependency order: first everything its parent chain was
   * promised (each ancestor's satisfied non-child dependencies, outermost
   * ancestor first: a sub-task of a parent that depends on a code task builds
   * on that commit too), then the task's own satisfied dependencies (a
   * combined parent's children are dependencies too). Same project only; each
   * task at most once.
   */
  prerequisiteCommits(task: Task): VerifiedCommit[] {
    const chain: Task[] = []
    for (let p = task.parentId ? this.store.getTask(task.parentId) : undefined; p; p = p.parentId ? this.store.getTask(p.parentId) : undefined) {
      chain.unshift(p)
    }
    const depIds: string[] = []
    for (const a of chain) for (const d of a.deps) if (this.store.getTask(d)?.parentId !== a.id) depIds.push(d)
    depIds.push(...task.deps)
    const out: VerifiedCommit[] = []
    const seen = new Set<string>()
    for (const depId of depIds) {
      if (seen.has(depId)) continue
      seen.add(depId)
      const dep = this.store.getTask(depId)
      if (!dep || dep.project !== task.project || !DEP_SATISFIED_STATES.includes(dep.state)) continue
      const v = this.verifiedDelivery(dep.id)
      const commit = v?.delivery.artifact.kind === 'git' ? v.delivery.artifact.commit : undefined
      if (v && commit) out.push({ taskId: dep.id, title: dep.title, deliveryId: v.delivery.id, commit })
    }
    return out
  }

  /** The deps of `task` that are its own children: the set an assemble parent closes over. */
  private childDeps(task: Task): string[] {
    return task.deps.filter((d) => this.store.getTask(d)?.parentId === task.id)
  }

  /**
   * An assemble parent in a repository project whose verified children
   * include code: integrated, not text-assembled. Only children count (the
   * same set integrationPlan merges), so a parent that keeps a non-child code
   * dependency but has text-only children is text-assembled, not stuck.
   */
  needsIntegration(task: Task): boolean {
    if (task.closing !== 'assemble' || !this.repoProject(task)) return false
    return this.childDeps(task).some((d) => this.verifiedDelivery(d)?.delivery.artifact.kind === 'git')
  }

  /**
   * The integration `parentId` needs now, or null when it needs none: an
   * assemble parent in 'tasked' whose children are all verified, in a
   * repository project, with at least one code child.
   */
  integrationPlan(parentId: string): IntegrationPlan | null {
    const parent = this.store.getTask(parentId)
    if (!parent || parent.state !== 'tasked' || parent.closing !== 'assemble' || !this.store.depsSatisfied(parent)) return null
    const project = this.repoProject(parent)
    if (!project) return null
    const order = new Map(parent.deps.map((d, i) => [d, i]))
    const children = this.store
      .listTasks({ parentId, limit: 2000 })
      .filter((c) => order.has(c.id))
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    if (children.length === 0) return null
    const parts: IntegrationPart[] = []
    const links: ArtifactLink[] = []
    for (const child of children) {
      const v = this.verifiedDelivery(child.id)
      if (!v) return null
      const a = v.delivery.artifact
      parts.push({
        taskId: child.id,
        title: child.title,
        deliveryId: v.delivery.id,
        verificationId: v.verification.id,
        kind: a.kind,
        commit: a.kind === 'git' ? (a.commit ?? null) : null,
        summary: a.summary,
        content: a.content ?? null,
      })
      links.push({
        taskId: child.id,
        title: child.title,
        deliveryId: v.delivery.id,
        verificationId: v.verification.id,
        revision: v.delivery.revision,
        attempt: v.delivery.attempt,
        summary: a.summary,
        href: `/api/deliveries/${v.delivery.id}`,
      })
    }
    if (!parts.some((p) => p.kind === 'git' && p.commit)) return null
    const base = this.base(parentId)
    const key = createHash('sha256')
      .update(JSON.stringify({ parentId, revision: parent.revision, base: base?.commit ?? null, parts: parts.map((p) => [p.taskId, p.deliveryId, p.commit]) }))
      .digest('hex')
      .slice(0, 24)
    return { parent, project, base, parts, links, key }
  }

  /** Every parent waiting for its children's code to be integrated. */
  integrationCandidates(): IntegrationPlan[] {
    return this.store
      .listTasks({ state: 'tasked', limit: 2000 })
      .filter((t) => t.closing === 'assemble')
      .map((t) => this.integrationPlan(t.id))
      .filter((p): p is IntegrationPlan => p !== null)
  }

  /**
   * Record a parent's integrated commit as its delivery (fenced): only while
   * the same integration is still due — same children, same verified
   * versions, still 'tasked' — so a repeated or stale call records nothing.
   * The integrated commit must already be in the project hub. The delivery is
   * then verified independently at exactly that commit, like any other.
   */
  recordIntegration(
    parentId: string,
    key: string,
    result: { repo: string; branch: string; commit: string; base: BaseRef; merges: string[] },
    actor = INTEGRATOR
  ): Task | null {
    let done = false
    this.store.db.transaction(() => {
      const plan = this.integrationPlan(parentId)
      if (!plan || plan.key !== key) return
      const { parent, parts, links } = plan
      const code = parts.filter((p) => p.kind === 'git')
      const text = parts.filter((p) => p.kind !== 'git')
      const sections = parts.map((p) => {
        const body = p.kind === 'git' ? `Commit ${p.commit} — ${p.summary}` : (p.content ?? p.summary).trim()
        return `## ${p.title}\n\n_Verified delivery ${p.deliveryId} of task ${p.taskId}._\n\n${body}`
      })
      const content =
        `# ${parent.title}\n\nIntegrated ${code.length} verified code change${code.length === 1 ? '' : 's'}` +
        `${text.length ? ` and ${text.length} verified text result${text.length === 1 ? '' : 's'}` : ''} ` +
        `on ${result.branch} from base ${result.base.branch ? `${result.base.branch}@` : ''}${result.base.commit.slice(0, 12)}.\n\n${sections.join('\n\n')}\n`
      const artifact = {
        kind: 'git' as const,
        repo: result.repo,
        branch: result.branch,
        commit: result.commit,
        base: result.base,
        summary: `Integrated ${parts.length} verified child result${parts.length === 1 ? '' : 's'} on ${result.branch}`,
        content,
        links,
      }
      const checks = [{ name: 'integration', status: 'pass' as const, detail: `merged ${code.length} verified commit(s) onto the base without conflicts` }]
      const attempt = this.store.listDeliveries(parentId).length + 1
      this.store.db
        .prepare(
          `INSERT INTO deliveries(id, task_id, revision, attempt, artifact, checks, unresolved, evidence, created_by, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`
        )
        .run(newId('d'), parentId, parent.revision, attempt, JSON.stringify(artifact), JSON.stringify(checks), '[]', result.merges.join('\n') || 'integrated by MAOP', ASSEMBLER, nowIso())
      this.event(parentId, EVENT.DELIVERY_RECORDED, ASSEMBLER, { attempt, artifactKind: 'git', summary: artifact.summary, assembled: true, integrated: true })
      this.event(parentId, EVENT.INTEGRATION_RECORDED, actor, { key, branch: result.branch, commit: result.commit, base: result.base, children: parts.map((p) => p.taskId) })
      this.store.db.prepare(`UPDATE tasks SET verify_attempts = 0 WHERE id = ?`).run(parentId)
      done = this.store.transition(parentId, ['tasked'], 'delivered', actor, { data: { assembled: true, integrated: true } }) !== null
    }).immediate()
    return done ? this.store.getTask(parentId)! : null
  }

  /**
   * The children's verified commits conflict: the parent stays open, blocked
   * with a reason naming the children and files, and a decision lands in the
   * owner's Needs you. Approving it retries the integration (after a child was
   * fixed); replanning the parent also clears it. Fenced like recordIntegration.
   */
  recordIntegrationConflict(
    parentId: string,
    key: string,
    conflict: { children: { taskId: string; title: string }[]; files: string[] },
    actor = INTEGRATOR
  ): Decision | null {
    let decision: Decision | null = null
    this.store.db.transaction(() => {
      const plan = this.integrationPlan(parentId)
      if (!plan || plan.key !== key) return
      const files = conflict.files.length ? conflict.files.join(', ') : '(files not reported)'
      const who = names(conflict.children)
      const rework = conflict.children.map((c) => `maop task rework ${c.taskId}`).join(' or ')
      const reason =
        `${INTEGRATION_CONFLICT} the verified work of ${who} conflicts in ${files}. ` +
        `Rework one of them on top of the other (${rework}): MAOP replaces it with a new task that starts from the other's verified commit. ` +
        `Or replan this task (maop task replan ${parentId} --reason "split the conflicting work").`
      const moved = this.store.transition(parentId, ['tasked'], 'blocked', actor, {
        blockedReason: reason,
        data: { reason: 'integration_conflict', key, children: conflict.children.map((c) => c.taskId), files: conflict.files },
      })
      if (!moved) return
      this.event(parentId, EVENT.INTEGRATION_CONFLICT, actor, { key, children: conflict.children, files: conflict.files })
      decision = this.store.createDecision({
        taskId: parentId,
        kind: 'decision',
        title: `Integration conflict in '${plan.parent.title}'`,
        description:
          `MAOP could not combine the verified work of ${who}: they change the same lines in ${files}. ` +
          `Nothing was merged and the task stays open. Rework one of them on top of the other (${rework}): ` +
          `MAOP replaces it with a new task with the same spec that starts from the other's verified commit, and integrates the replacement. ` +
          `Or replan the task (maop task replan ${parentId} --reason "split the conflicting work") to split the work differently. ` +
          `Approving this only retries the integration as it is.`,
        payload: { type: 'integration_conflict', parentId, key, children: conflict.children, files: conflict.files },
        requestedBy: actor,
      })
    }).immediate()
    return decision
  }

  /**
   * Act on the owner's answers to integration conflicts: an approved conflict
   * decision sends its still-blocked parent back to 'tasked' (the next
   * integration pass retries with the children's current verified versions);
   * a pending one whose parent has moved on (replanned, revised, canceled) is
   * withdrawn so Needs you only shows live questions. Returns the retried ids.
   */
  reconcileConflicts(actor = INTEGRATOR): string[] {
    const retried: string[] = []
    const conflictOf = (d: Decision) => (d.payload as { type?: string } | null)?.type === 'integration_conflict'
    for (const task of this.store.listTasks({ state: 'blocked', limit: 2000 })) {
      if (!task.blockedReason?.startsWith(INTEGRATION_CONFLICT)) continue
      const latest = this.store.listDecisions({ taskId: task.id, limit: 50 }).find(conflictOf)
      if (latest?.status !== 'approved') continue
      if (this.store.transition(task.id, ['blocked'], 'tasked', actor, { data: { reason: 'integration_retry', decisionId: latest.id } })) retried.push(task.id)
    }
    for (const d of this.store.listDecisions({ status: 'pending', limit: 1000 })) {
      if (!conflictOf(d) || !d.taskId) continue
      const task = this.store.getTask(d.taskId)
      if (task && task.state === 'blocked' && task.blockedReason?.startsWith(INTEGRATION_CONFLICT)) continue
      if (task?.state === 'awaiting_approval') continue
      this.store.resolveDecision(d.id, 'denied', actor, 'withdrawn: the task moved on (replanned, revised or closed); there is nothing left to decide')
    }
    return retried
  }

  /**
   * The owner's exit from an integration conflict: replace one conflicting
   * verified child with a new task that has the same spec, a note naming the
   * conflict, and the other conflicting children as dependencies — so it
   * starts from their verified commits (prerequisite hand-down) and its work
   * merges cleanly on top of them. The old child is superseded (its verified
   * record stays), the replacement takes its place in the parent's deps and
   * plan key (a later replan reuses it), the parent goes back to 'tasked' to
   * wait for it, and the open conflict decision is withdrawn. Throws an Error
   * naming why when `childId` is not a child in a current integration
   * conflict.
   */
  reworkConflictChild(childId: string, actor: string): { replacement: Task; superseded: Task; parent: Task } {
    let out: { replacement: Task; superseded: Task; parent: Task } | null = null
    this.store.db.transaction(() => {
      const child = this.store.getTask(childId)
      if (!child) throw new Error(`no task ${childId}`)
      const parent = child.parentId ? this.store.getTask(child.parentId) : undefined
      if (!parent || parent.state !== 'blocked' || !parent.blockedReason?.startsWith(INTEGRATION_CONFLICT)) {
        throw new Error(`${childId} is not part of an integration conflict: only a child of a parent blocked by an integration conflict can be reworked`)
      }
      if (parent.owner.trim() && actor !== parent.owner) throw new Error(`only the owner ${parent.owner} can rework the children of ${parent.id}`)
      const decision = this.store
        .listDecisions({ taskId: parent.id, limit: 50 })
        .find((d) => (d.payload as { type?: string } | null)?.type === 'integration_conflict')
      const payload = (decision?.payload ?? {}) as { children?: { taskId: string; title: string }[]; files?: string[] }
      const involved = payload.children ?? []
      if (!involved.some((c) => c.taskId === childId)) {
        throw new Error(`${childId} is not one of the conflicting children of ${parent.id} (${involved.map((c) => c.taskId).join(', ') || 'none recorded'})`)
      }
      if (!DEP_SATISFIED_STATES.includes(child.state)) throw new Error(`${childId} is ${child.state}, not verified`)
      const others = involved.filter((c) => c.taskId !== childId && parent.deps.includes(c.taskId))
      const files = (payload.files ?? []).join(', ') || '(files not reported)'
      const note =
        `Rework after an integration conflict: the verified work of '${child.title}' (${child.id}) conflicted with ` +
        `${names(others)} in ${files}. This task starts from ${others.length === 1 ? 'that task’s' : 'their'} verified commit${others.length === 1 ? '' : 's'}: ` +
        `make the same change on top of ${others.length === 1 ? 'it' : 'them'}, keeping what ${others.length === 1 ? 'it' : 'they'} did.`
      const scope = { ...(child.scope as Record<string, unknown>) }
      scope['notes'] = [typeof scope['notes'] === 'string' ? scope['notes'] : '', note].filter(Boolean).join('\n\n')
      const replacement = this.store.createTask(
        {
          project: child.project,
          parentId: parent.id,
          title: child.title,
          outcome: child.outcome,
          owner: child.owner,
          role: child.role,
          verifyRole: child.verifyRole,
          acceptanceCriteria: child.acceptanceCriteria,
          deliverable: child.deliverable,
          scope,
          deps: [...new Set([...child.deps, ...others.map((o) => o.taskId)])],
          context: child.context,
          priority: child.priority,
          maxAttempts: child.maxAttempts,
          requiresAck: child.requiresAck,
        } as Parameters<Store['createTask']>[0],
        actor,
        { requirements: child.lineage?.requirements ?? [], eventData: { reworkOf: child.id, conflict: { parentId: parent.id, files: payload.files ?? [] } } }
      )
      // the replacement takes the old child's place: plan key (a replan reuses it) and parent dep
      const keys = this.store.db.prepare(`SELECT plan_key, plan_spec_hash FROM tasks WHERE id = ?`).get(child.id) as { plan_key: string | null; plan_spec_hash: string | null }
      this.store.db.prepare(`UPDATE tasks SET plan_key = NULL WHERE id = ?`).run(child.id)
      this.store.db.prepare(`UPDATE tasks SET plan_key = ?, plan_spec_hash = ? WHERE id = ?`).run(keys.plan_key, keys.plan_spec_hash, replacement.id)
      const deps = parent.deps.map((d) => (d === child.id ? replacement.id : d))
      this.store.db.prepare(`UPDATE tasks SET deps = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(deps), nowIso(), parent.id)
      // unfinished siblings that waited on the old child wait on the replacement
      for (const s of this.store.listTasks({ parentId: parent.id, limit: 2000 })) {
        if (s.id === replacement.id || !s.deps.includes(child.id) || ['done', 'failed', 'canceled', 'superseded'].includes(s.state)) continue
        const next = s.deps.map((d) => (d === child.id ? replacement.id : d))
        this.store.db.prepare(`UPDATE tasks SET deps = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(next), nowIso(), s.id)
      }
      // a verified child is terminal or nearly: superseding it is the one
      // terminal-to-terminal edge (state-machine.md), its record stays intact
      const superseded = this.store.transition(child.id, ['verified', 'presented', 'done'], 'superseded', actor, {
        data: { byTaskId: replacement.id, reason: 'conflict_rework' },
      })
      if (!superseded) throw new Error(`${childId} changed state; try again`)
      this.store.db.prepare(`UPDATE tasks SET superseded_by = ? WHERE id = ?`).run(replacement.id, child.id)
      const back = this.store.transition(parent.id, ['blocked'], 'tasked', actor, { data: { reason: 'conflict_rework', reworked: child.id, replacement: replacement.id } })
      if (!back) throw new Error(`${parent.id} changed state; try again`)
      if (decision?.status === 'pending') {
        this.store.resolveDecision(decision.id, 'denied', actor, `withdrawn: '${child.title}' is being reworked on top of ${names(others)} (${replacement.id})`)
      }
      this.store.appendNote(replacement.id, actor, note)
      out = { replacement: this.store.getTask(replacement.id)!, superseded: this.store.getTask(child.id)!, parent: this.store.getTask(parent.id)! }
    }).immediate()
    return out!
  }

  // -- result publication and owner actions -----------------------------------

  /** The verified code result of a root, when it has one. */
  rootResult(rootId: string): { root: Task; project: Project; verified: VerifiedDelivery; commit: string } | null {
    const root = this.store.getTask(rootId)
    if (!root || root.parentId) return null
    const project = this.repoProject(root)
    if (!project) return null
    const verified = this.verifiedDelivery(root.id)
    const commit = verified?.delivery.artifact.kind === 'git' ? verified.delivery.artifact.commit : undefined
    return verified && commit ? { root, project, verified, commit } : null
  }

  /**
   * Verified root results due for (another) publication attempt: never
   * attempted, or whose latest attempt failed and whose backoff has elapsed
   * (the outbox dedupes by key).
   */
  publishCandidates(now = Date.now()): PublishCandidate[] {
    const out: PublishCandidate[] = []
    for (const root of this.store.listTasks({ rootsOnly: true, state: ['verified', 'presented', 'done'], newestFirst: true, limit: 2000 })) {
      const r = this.rootResult(root.id)
      if (!r) continue
      const key = this.publishKey(root.id, r.commit, { now })
      if (key) out.push({ ...r, key })
    }
    return out
  }

  /** Every publication attempt of a root's result commit, first attempt first (`publish:<root>:<commit>`, then `#2`, `#3`, …). */
  publishAttempts(rootId: string, commit: string): ExternalAction[] {
    const base = `publish:${rootId}:${commit}`
    const n = (k: string) => (k === base ? 1 : Number(k.slice(base.length + 1)))
    return (
      this.store.db
        .prepare(`SELECT idempotency_key FROM external_actions WHERE task_id = ? AND kind = ?`)
        .all(rootId, RESULT_ACTION.PUBLISH) as { idempotency_key: string }[]
    )
      .map((r) => r.idempotency_key)
      .filter((k) => k === base || (k.startsWith(`${base}#`) && Number.isInteger(n(k))))
      .sort((a, b) => n(a) - n(b))
      .map((k) => this.store.getExternalActionByKey(k)!)
      .filter(Boolean)
  }

  /**
   * When the next automatic publication attempt is due after `attempts`
   * (the latest one failed): 1 minute after the first failure, doubling, at
   * most an hour apart; null once PUBLISH_RETRY.maxAttempts have failed (the
   * owner can still retry).
   */
  nextPublishAt(attempts: ExternalAction[]): string | null {
    const latest = attempts.at(-1)
    if (!latest || latest.status !== 'failed' || attempts.length >= PUBLISH_RETRY.maxAttempts) return null
    const delay = Math.min(PUBLISH_RETRY.firstDelayMs * 2 ** (attempts.length - 1), PUBLISH_RETRY.maxDelayMs)
    return new Date(Date.parse(latest.updatedAt) + delay).toISOString()
  }

  /**
   * The key to enqueue a publication attempt under now, or null when none is
   * due: the base key when never attempted; `<base>#<n+1>` when the latest of
   * n attempts failed and its backoff elapsed (`force`, the owner's retry:
   * right away, past the automatic limit). Null while an attempt is pending,
   * running or succeeded.
   */
  publishKey(rootId: string, commit: string, opts: { now?: number; force?: boolean } = {}): string | null {
    const base = `publish:${rootId}:${commit}`
    const attempts = this.publishAttempts(rootId, commit)
    const latest = attempts.at(-1)
    if (!latest) return base
    if (latest.status !== 'failed' || attempts.some((a) => a.status === 'succeeded')) return null
    if (!opts.force) {
      const due = this.nextPublishAt(attempts)
      if (!due || Date.parse(due) > (opts.now ?? Date.now())) return null
    }
    return `${base}#${attempts.length + 1}`
  }

  /** Result actions recorded for a root, oldest first. */
  resultActions(rootId: string): ExternalAction[] {
    const ph = RESULT_ACTION_KINDS.map(() => '?').join(',')
    const ids = (
      this.store.db
        .prepare(`SELECT idempotency_key FROM external_actions WHERE task_id = ? AND kind IN (${ph}) ORDER BY created_at ASC, rowid ASC`)
        .all(rootId, ...RESULT_ACTION_KINDS) as { idempotency_key: string }[]
    ).map((r) => r.idempotency_key)
    return ids.map((k) => this.store.getExternalActionByKey(k)!).filter(Boolean)
  }

  /** The publication of a root's result commit: the succeeded attempt if any, else the latest attempt, else null. */
  publication(rootId: string, commit: string): ExternalAction | null {
    const attempts = this.publishAttempts(rootId, commit)
    return attempts.find((a) => a.status === 'succeeded') ?? attempts.at(-1) ?? null
  }

  /**
   * Record an owner-initiated result action: a decision (kind external_action,
   * the exact payload) approved by the owner who asked — the click or command
   * is the approval — and an outbox action linked to it under an idempotency
   * key. Asking again for an action that is pending, running or done returns
   * that action instead of a second one; only a failed one can be asked for
   * again (under a new key), so nothing is ever repeated blindly.
   */
  requestOwnerAction(input: {
    rootId: string
    kind: OwnerResultAction
    keyBase: string
    payload: Record<string, unknown>
    title: string
    description: string
    by: string
  }): { action: ExternalAction; decision: Decision | null; reused: boolean } {
    let out: { action: ExternalAction; decision: Decision | null; reused: boolean } | null = null
    this.store.db.transaction(() => {
      let key = input.keyBase
      for (let n = 2; ; n++) {
        const existing = this.store.getExternalActionByKey(key)
        if (!existing) break
        if (existing.status !== 'failed') {
          out = { action: existing, decision: existing.decisionId ? (this.store.getDecision(existing.decisionId) ?? null) : null, reused: true }
          return
        }
        key = `${input.keyBase}#${n}`
      }
      const decision = this.store.createDecision({
        taskId: input.rootId,
        kind: 'external_action',
        title: input.title,
        description: input.description,
        payload: input.payload,
        requestedBy: input.by,
      })
      const approved = this.store.resolveDecision(decision.id, 'approved', input.by, 'requested by the owner from the result view')
      const kind = input.kind === 'merge' ? RESULT_ACTION.MERGE : input.kind === 'push' ? RESULT_ACTION.PUSH : RESULT_ACTION.REMOTE
      const action = this.store.enqueueExternalAction({ kind, payload: input.payload, idempotencyKey: key, taskId: input.rootId, decisionId: decision.id })!
      out = { action, decision: approved, reused: false }
    }).immediate()
    return out!
  }

  /**
   * The dispatch gate for result actions (authority.md §5.5 for these kinds):
   * an owner action runs only with an approved decision whose payload hash
   * equals the action's payload. Publication needs none (it only adds a ref).
   */
  dispatchRefusal(action: ExternalAction): string | null {
    if (action.kind === RESULT_ACTION.PUBLISH) return null
    if (!action.decisionId) return 'no decision authorizes this action'
    const d = this.store.getDecision(action.decisionId)
    if (!d) return `decision ${action.decisionId} is missing`
    if (d.status !== 'approved') return `decision ${d.id} is ${d.status}, not approved`
    const hash = createHash('sha256').update(JSON.stringify(action.payload ?? null)).digest('hex')
    if (hash !== d.payloadHash) return `the action's payload no longer matches decision ${d.id}; a new decision is required`
    return null
  }

  /** Echo a result action's outcome on the task so the record alone says what happened. */
  noteResult(taskId: string | null, type: string, actor: string, data: Record<string, unknown>): void {
    this.event(taskId, type, actor, data)
  }
}
