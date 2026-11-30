import Database from 'better-sqlite3'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { claimEligibility, type ClaimCandidate } from './eligibility.ts'
import { newId, nowIso } from './ids.ts'
import type { PlanningLimits } from './config.ts'
import { ProjectRegistry } from './registry.ts'
import { PURGE_DEFAULT_STATES, purgeEligibility, purgedBeforeKey, validatePurgeStates } from './purge.ts'
import { GitDeliveries } from './git-delivery.ts'
import { ADDED_COLUMNS, ADDED_INDEXES_SQL, SCHEMA_SQL, SCHEMA_VERSION } from './schema.ts'
import {
  assessHandoff,
  checkDeliveryVersion,
  checkVerification,
  criteriaFromRow,
  type Criterion,
  describeGaps,
  type HandoffGap,
  type HandoffPurpose,
  HandoffAuthorityError,
  MATERIAL_FIELDS,
  normalizeCriteria,
} from './handoff.ts'
import {
  type ArtifactLink,
  type Assignment,
  type Claim,
  type Decision,
  type Delivery,
  type DemandSummary,
  DEP_SATISFIED_STATES,
  EVENT,
  type EventRecord,
  type ExternalAction,
  childKind,
  orderPlanChildren,
  planChildKey,
  resolvedClosing,
  type ParsedWorkerOutcome,
  PLANNER_ROLE,
  type PlanRecord,
  type PurgeResult,
  type RoleStats,
  type RunRecord,
  type Step,
  type Task,
  type TaskCost,
  type TaskLineage,
  type TaskSpecInput,
  TaskSpecInputSchema,
  type TaskState,
  TERMINAL_STATES,
  type VerificationRecord,
  type VerificationSubject,
  type WorkerInfo,
  type WorkerOutcome,
  WorkerOutcomeSchema,
} from './types.ts'

// -- helpers ----------------------------------------------------------------

const J = {
  parse<T>(text: string | null | undefined, fallback: T): T {
    if (text == null) return fallback
    try {
      return JSON.parse(text) as T
    } catch {
      return fallback
    }
  },
  str(value: unknown): string {
    return JSON.stringify(value ?? null)
  },
}

export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex')
}

/**
 * Split a list into batches of at most `size` items. Used to keep IN (?,...)
 * expansions below SQLite's bound-variable cap (~32k) on large purges.
 */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error(`chunk: size must be a positive integer, got ${size}`)
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

const PURGE_CHUNK_SIZE = 500

/** The deliverer recorded on assembled parent deliveries: MAOP itself, never a worker. */
export const ASSEMBLER = 'maop:assembler'

const DEFAULT_PLANNING: PlanningLimits = { maxDepth: 3, maxTasksPerIntake: 40, maxPlanningRounds: 3 }

/** sha256 of a value's JSON: plan and child-assignment identity. */
function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')
}

/** blockedReason prefix of a task held because its handoff is incomplete. */
export const HANDOFF_HOLD = 'Handoff incomplete:'

/** The claim a task's state leads to. */
function handoffPurposeOf(task: Task): HandoffPurpose {
  if (task.state === 'delivered' || task.state === 'verifying') return 'verify'
  return task.role && task.state !== 'planning' ? 'execute' : 'plan'
}

function rowToTask(r: Record<string, unknown>): Task {
  return {
    id: r.id as string,
    project: r.project as string,
    parentId: (r.parent_id as string | null) ?? undefined,
    revision: r.revision as number,
    title: r.title as string,
    outcome: r.outcome as string,
    owner: r.owner as string,
    role: (r.role as string | null) ?? undefined,
    verifyRole: r.verify_role as string,
    acceptanceCriteria: criteriaFromRow(J.parse(r.acceptance_criteria as string, [])),
    deliverable: (r.deliverable as string | null) ?? '',
    lineage: J.parse(r.lineage as string | null, null),
    planKey: (r.plan_key as string | null) ?? null,
    closing: (r.closing as 'assemble' | 'combine' | null) ?? null,
    scope: J.parse(r.scope as string, {}),
    deps: J.parse(r.deps as string, []),
    context: J.parse(r.context as string, []),
    priority: r.priority as number,
    maxAttempts: r.max_attempts as number,
    attempts: r.attempts as number,
    verifyAttempts: (r.verify_attempts as number) ?? 0,
    requiresAck: Boolean(r.requires_ack),
    state: r.state as TaskState,
    runAfter: (r.run_after as string | null) ?? null,
    blockedReason: (r.blocked_reason as string | null) ?? null,
    supersededBy: (r.superseded_by as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  }
}

function rowToClaim(r: Record<string, unknown>): Claim {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    revision: r.revision as number,
    step: r.step as Step,
    attempt: r.attempt as number,
    agentId: r.agent_id as string,
    role: r.role as string,
    roleVersion: (r.role_version as string | null) ?? null,
    token: r.token as string,
    status: r.status as Claim['status'],
    sessionId: (r.session_id as string | null) ?? null,
    claimedAt: r.claimed_at as string,
    expiresAt: r.expires_at as string,
    heartbeatAt: r.heartbeat_at as string,
  }
}

function rowToRun(r: Record<string, unknown>): RunRecord {
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    claimId: r.claim_id as string,
    step: r.step as Step,
    role: r.role as string,
    roleVersion: (r.role_version as string | null) ?? null,
    agentId: r.agent_id as string,
    runner: (r.runner as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    inputTokens: (r.input_tokens as number | null) ?? null,
    outputTokens: (r.output_tokens as number | null) ?? null,
    costUsd: (r.cost_usd as number | null) ?? null,
    turns: (r.turns as number | null) ?? null,
    durationMs: (r.duration_ms as number | null) ?? null,
    outcomeStatus: r.outcome_status as string,
    transition: (r.transition as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    createdAt: r.created_at as string,
  }
}


function rowToDecision(r: Record<string, unknown>): Decision {
  return {
    id: r.id as string,
    taskId: (r.task_id as string | null) ?? null,
    kind: r.kind as Decision['kind'],
    title: r.title as string,
    description: r.description as string,
    payload: J.parse(r.payload as string, null),
    payloadHash: r.payload_hash as string,
    requestedBy: r.requested_by as string,
    status: r.status as Decision['status'],
    decidedBy: (r.decided_by as string | null) ?? null,
    decidedAt: (r.decided_at as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    createdAt: r.created_at as string,
  }
}

export interface ClaimRequest {
  agentId: string
  /** Roles this worker can run. */
  roles: string[]
  /** Role name → role content-hash version (recorded on the claim, principle 5). */
  roleVersions?: Record<string, string>
  /**
   * Waive the no-self-verification rule (authority.md §4.3) for this request.
   * Workers pass the deployment flag `MaopConfig.allowSelfVerify` here; a
   * granted waiver is recorded on the claim.created event as
   * `selfVerifyWaived: true`.
   */
  allowSelfVerify?: boolean
  leaseMs?: number
  project?: string
  /** Restrict to a specific task (used by tests and targeted re-runs). */
  taskId?: string
}

export type CompleteResult =
  | { ok: true; task: Task; transition: string }
  | { ok: false; reason: 'stale_token' | 'lease_expired' | 'bad_state' | 'invalid_outcome'; detail?: string }

const DEFAULT_LEASE_MS = 5 * 60_000
const BACKOFF_BASE_MS = 30_000
const BACKOFF_CAP_MS = 15 * 60_000

/**
 * The shared task record. Single SQLite file; every mutation appends an event.
 * All step-finishing writes are fenced by claim tokens (guiding principle 8).
 *
 * Every read-then-write transaction runs as BEGIN IMMEDIATE: with the default
 * deferred mode, a commit by another process (orchestrator, worker, CLI all
 * open the same file) between a transaction's first read and first write fails
 * instantly with SQLITE_BUSY_SNAPSHOT — a stale snapshot can never be upgraded,
 * so busy_timeout does not apply. Taking the write lock up front serializes
 * writers cleanly; busy_timeout does apply to BEGIN IMMEDIATE.
 */
export class Store {
  readonly db: Database.Database
  /** The project registry and owner settings (schema v5). */
  readonly projects: ProjectRegistry
  /** Project code delivery records: base, prerequisites, integration, result actions (git-delivery.ts). */
  readonly git: GitDeliveries

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('foreign_keys = ON')
    // Read the stored version BEFORE running any DDL: a newer-versioned
    // database must be refused with its file untouched. On a fresh db the meta
    // table does not exist yet, so probe sqlite_master first.
    let stored: string | null = null
    const hasMeta = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'`)
      .get() as { name: string } | undefined
    if (hasMeta) {
      const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
        | { value: string }
        | undefined
      stored = row?.value ?? null
    }
    if (stored != null && Number(stored) > SCHEMA_VERSION) {
      this.db.close()
      throw new Error(
        `database schema version ${stored} is newer than this code's ${SCHEMA_VERSION}; refusing to open`
      )
    }
    this.db.exec(SCHEMA_SQL)
    this.db
      .prepare(`INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO NOTHING`)
      .run(String(SCHEMA_VERSION))
    for (const { table, column, ddl } of ADDED_COLUMNS) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    }
    this.db.exec(ADDED_INDEXES_SQL)
    // v1 -> v2 adds only the runs table (IF NOT EXISTS above); v2 -> v3 only ADDED_COLUMNS.
    if (stored != null && Number(stored) < SCHEMA_VERSION) {
      this.db.prepare(`UPDATE meta SET value = ? WHERE key = 'schema_version'`).run(String(SCHEMA_VERSION))
    }
    // v4 -> v5: every project id already used by tasks becomes a registered
    // (legacy, path-less) project, so its history stays reachable.
    this.projects = new ProjectRegistry(this.db)
    this.projects.registerLegacy()
    this.projects.canonicalizePaths()
    this.git = new GitDeliveries(this)
  }

  close(): void {
    this.db.close()
  }

  // -- events ---------------------------------------------------------------

  private event(taskId: string | null, type: string, actor: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO events(id, task_id, type, actor, data, created_at) VALUES(?,?,?,?,?,?)`)
      .run(newId('ev'), taskId, type, actor, J.str(data), nowIso())
  }

  appendNote(taskId: string | null, actor: string, text: string): void {
    this.event(taskId, EVENT.NOTE, actor, { text })
  }

  listEvents(opts: { taskId?: string; afterSeq?: number; limit?: number } = {}): EventRecord[] {
    const limit = Math.min(opts.limit ?? 200, 1000)
    const where: string[] = []
    const params: unknown[] = []
    if (opts.taskId) {
      where.push('task_id = ?')
      params.push(opts.taskId)
    }
    if (opts.afterSeq != null) {
      where.push('seq > ?')
      params.push(opts.afterSeq)
    }
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq ${
      opts.afterSeq != null ? 'ASC' : 'DESC'
    } LIMIT ?`
    params.push(limit)
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    const out = rows.map((r) => ({
      seq: r.seq as number,
      id: r.id as string,
      taskId: (r.task_id as string | null) ?? null,
      type: r.type as string,
      actor: r.actor as string,
      data: J.parse(r.data as string, {}),
      createdAt: r.created_at as string,
    }))
    return opts.afterSeq != null ? out : out.reverse()
  }

  // -- tasks ----------------------------------------------------------------

  /**
   * The handoff gaps for `task` (handoff.ts), for the claim its state leads
   * to: verify for delivered work, execute when a role is set, else plan.
   */
  handoffGaps(task: Task, purpose: HandoffPurpose = handoffPurposeOf(task)): HandoffGap[] {
    return assessHandoff(task, purpose, { depExists: (id) => this.getTask(id) !== undefined })
  }

  /**
   * The criteria of the source PRD a planned child may reference by id: the
   * root task's criteria, walking up through parent_id.
   */
  private sourceCriteria(parentId: string | undefined): (ref: string) => Criterion | undefined {
    // the planning task's own criteria first (a brief's AC-n), then up the
    // tree to the source PRD's (the root's PRD-n)
    const chain: Task[] = []
    let t = parentId ? this.getTask(parentId) : undefined
    const seen = new Set<string>()
    while (t && !seen.has(t.id)) {
      seen.add(t.id)
      chain.push(t)
      t = t.parentId ? this.getTask(t.parentId) : undefined
    }
    return (ref) => {
      for (const owner of chain) {
        const c = owner.acceptanceCriteria.find((x) => x.id === ref)
        if (c) return { ...c, source: `${c.id} of ${owner.id} rev ${owner.revision}` }
      }
      return undefined
    }
  }

  createTask(
    input: TaskSpecInput,
    actor = 'system',
    opts: { hold?: boolean; planKey?: string; planSpecHash?: string; requirements?: string[]; eventData?: Record<string, unknown> } = {}
  ): Task {
    const parsed = TaskSpecInputSchema.parse(input)
    // A task in a project with a repository works in that repository unless
    // its scope names another one.
    const project = this.projects.get(parsed.project)
    if (project?.path && !parsed.scope.repo) parsed.scope = { ...parsed.scope, repo: project.path }
    const { criteria, unresolved } = normalizeCriteria(parsed.acceptanceCriteria, [], this.sourceCriteria(parsed.parentId))
    if (unresolved.length) throw new Error(`unknown source criterion reference: ${unresolved.join(', ')}`)
    const spec = { ...parsed, acceptanceCriteria: criteria }
    const id = newId('t')
    const now = nowIso()
    const gaps = assessHandoff({ ...spec, id }, spec.role ? 'execute' : 'plan', { depExists: (d) => this.getTask(d) !== undefined })
    const parent = spec.parentId ? this.getTask(spec.parentId) : undefined
    const lineage: TaskLineage | null = parent
      ? {
          rootId: parent.lineage?.rootId ?? this.rootOf(parent.id).id,
          rootRevision: parent.lineage?.rootRevision ?? this.rootOf(parent.id).revision,
          depth: this.depthOf(parent) + 1,
          requirements: opts.requirements ?? [],
        }
      : null
    // opts.hold parks the task in 'intake' regardless of completeness: intake parking for the CLI's no-dispatch path.
    const state: TaskState = opts.hold || gaps.length > 0 ? 'intake' : 'tasked'
    this.db.transaction(() => {
      // a project first named by a task is registered (legacy, no path) so
      // the registry always lists every project that has history
      if (!project) {
        this.db
          .prepare(
            `INSERT INTO projects(id, name, path, source, status, created_at, updated_at) VALUES(?, ?, NULL, 'legacy', 'active', ?, ?) ON CONFLICT(id) DO NOTHING`
          )
          .run(spec.project, spec.project, now, now)
      }
      this.db
        .prepare(
          `INSERT INTO tasks(id, project, parent_id, title, outcome, owner, role, verify_role,
             acceptance_criteria, scope, deps, context, priority, max_attempts, requires_ack,
             state, created_at, updated_at, deliverable, lineage, plan_key, plan_spec_hash)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(
          id,
          spec.project,
          spec.parentId ?? null,
          spec.title,
          spec.outcome,
          spec.owner,
          spec.role ?? null,
          spec.verifyRole,
          J.str(spec.acceptanceCriteria),
          J.str(spec.scope),
          J.str(spec.deps),
          J.str(spec.context),
          spec.priority,
          spec.maxAttempts,
          spec.requiresAck ? 1 : 0,
          state,
          now,
          now,
          spec.deliverable,
          lineage ? J.str(lineage) : null,
          opts.planKey ?? null,
          opts.planSpecHash ?? null
        )
      this.db
        .prepare(`INSERT INTO task_revisions(task_id, revision, spec, reason, kind, created_at) VALUES(?,?,?,?,'spec',?)`)
        .run(id, 1, J.str(spec), 'created', now)
      this.event(id, EVENT.TASK_CREATED, actor, {
        title: spec.title,
        state,
        role: spec.role ?? null,
        ...(opts.hold ? { hold: true } : {}),
        ...(gaps.length ? { handoffGaps: gaps.map((g) => g.field) } : {}),
        ...(opts.eventData ?? {}),
      })
    }).immediate()
    return this.getTask(id)!
  }

  /** The root of `taskId`'s work tree (itself when it has no parent). */
  rootOf(taskId: string): Task {
    let t = this.getTask(taskId)
    if (!t) throw new Error(`no task ${taskId}`)
    const seen = new Set<string>()
    while (t.parentId && !seen.has(t.id)) {
      seen.add(t.id)
      const up = this.getTask(t.parentId)
      if (!up) break
      t = up
    }
    return t
  }

  /** 0 for a root; lineage.depth when recorded, else counted through parent_id (pre-v4 rows). */
  depthOf(task: Task): number {
    if (task.lineage) return task.lineage.depth
    let depth = 0
    let t: Task | undefined = task
    const seen = new Set<string>()
    while (t?.parentId && !seen.has(t.id)) {
      seen.add(t.id)
      depth += 1
      t = this.getTask(t.parentId)
    }
    return depth
  }

  /** Every task under `rootId`, breadth-first, excluding the root. */
  descendants(rootId: string): Task[] {
    const out: Task[] = []
    const queue = [rootId]
    const seen = new Set(queue)
    while (queue.length) {
      for (const child of this.listTasks({ parentId: queue.shift()!, limit: 2000 })) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push(child)
        queue.push(child.id)
      }
    }
    // listTasks orders by priority; keep plan order (creation) within the tree
    return out
  }

  listPlans(taskId: string): PlanRecord[] {
    return (
      this.db.prepare(`SELECT * FROM plans WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`).all(taskId) as Record<string, unknown>[]
    ).map((r) => ({
      id: r.id as string,
      taskId: r.task_id as string,
      revision: r.revision as number,
      attempt: r.attempt as number,
      size: r.size as PlanRecord['size'],
      rationale: r.rationale as string,
      status: r.status as PlanRecord['status'],
      planHash: r.plan_hash as string,
      children: J.parse(r.children as string, []),
      stopReason: (r.stop_reason as string | null) ?? null,
      createdBy: r.created_by as string,
      createdAt: r.created_at as string,
    }))
  }

  getTask(id: string): Task | undefined {
    const r = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    return r ? rowToTask(r) : undefined
  }

  /**
   * rootsOnly: tasks without a parent (PRDs and standalone tasks).
   * newestFirst: newest first, so a capped read keeps recent work (default: priority, then oldest first).
   */
  listTasks(
    filter: { state?: TaskState | TaskState[]; project?: string; parentId?: string; rootsOnly?: boolean; newestFirst?: boolean; limit?: number } = {}
  ): Task[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.state) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state]
      where.push(`state IN (${states.map(() => '?').join(',')})`)
      params.push(...states)
    }
    if (filter.project) {
      where.push('project = ?')
      params.push(filter.project)
    }
    if (filter.parentId) {
      where.push('parent_id = ?')
      params.push(filter.parentId)
    }
    if (filter.rootsOnly) where.push('parent_id IS NULL')
    const sql = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${filter.newestFirst ? 'created_at DESC, rowid DESC' : 'priority DESC, created_at ASC'} LIMIT ?`
    params.push(Math.min(filter.limit ?? 500, 2000))
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToTask)
  }

  /**
   * Guarded state transition: succeeds only when the task is currently in one
   * of `from`. Returns the updated task or null when the guard failed.
   */
  transition(
    id: string,
    from: TaskState[],
    to: TaskState,
    actor: string,
    extra: { blockedReason?: string | null; runAfter?: string | null; data?: Record<string, unknown> } = {}
  ): Task | null {
    const placeholders = from.map(() => '?').join(',')
    let changed = 0
    this.db.transaction(() => {
      const res = this.db
        .prepare(
          `UPDATE tasks SET state = ?, blocked_reason = ?, run_after = ?, updated_at = ?
           WHERE id = ? AND state IN (${placeholders})`
        )
        .run(to, extra.blockedReason ?? null, extra.runAfter ?? null, nowIso(), id, ...from)
      changed = res.changes
      if (changed > 0) this.event(id, EVENT.TASK_STATE, actor, { to, from, ...(extra.data ?? {}) })
    }).immediate()
    return changed > 0 ? this.getTask(id)! : null
  }

  /**
   * A draft: created held in 'intake' (opts.hold — intake without dispatch)
   * and never released since (every revision kept it in 'intake'). Only
   * release (intake.ts releaseDraft) dispatches a draft.
   */
  isDraft(taskId: string): boolean {
    const task = this.getTask(taskId)
    if (!task || task.state !== 'intake') return false
    const rows = this.db
      .prepare(`SELECT type, data FROM events WHERE task_id = ? AND type IN (?, ?) ORDER BY seq ASC`)
      .all(taskId, EVENT.TASK_CREATED, EVENT.TASK_REVISED) as { type: string; data: string }[]
    const created = rows.find((r) => r.type === EVENT.TASK_CREATED)
    if (!created || J.parse<{ hold?: boolean }>(created.data, {}).hold !== true) return false
    return rows.every((r) => r.type !== EVENT.TASK_REVISED || J.parse<{ state?: string }>(r.data, {}).state === 'intake')
  }

  /**
   * Amend the spec: bumps revision, snapshots it, and re-routes via `tasked`
   * — except a draft, which stays in 'intake' until it is released
   * (`opts.release`, used only by intake.ts releaseDraft). A scope patch that
   * names no repository keeps the project's (as createTask fills it).
   */
  reviseTask(
    id: string,
    patch: Partial<TaskSpecInput>,
    reason: string,
    actor: string,
    opts: { eventData?: Record<string, unknown>; release?: boolean } = {}
  ): Task | null {
    const task = this.getTask(id)
    if (!task || TERMINAL_STATES.includes(task.state)) return null
    const parsedPatch = TaskSpecInputSchema.partial().parse(patch)
    const patchCriteria = parsedPatch.acceptanceCriteria
      ? normalizeCriteria(parsedPatch.acceptanceCriteria, task.acceptanceCriteria, this.sourceCriteria(task.parentId))
      : undefined
    if (patchCriteria?.unresolved.length) throw new Error(`unknown source criterion reference: ${patchCriteria.unresolved.join(', ')}`)
    this.assertOwnerFor(task, actor, {
      outcome: parsedPatch.outcome,
      owner: parsedPatch.owner,
      acceptanceCriteria: patchCriteria?.criteria,
    })
    const merged = TaskSpecInputSchema.parse({
      project: task.project,
      parentId: task.parentId,
      title: task.title,
      outcome: task.outcome,
      owner: task.owner,
      role: task.role,
      verifyRole: task.verifyRole,
      scope: task.scope,
      deps: task.deps,
      context: task.context,
      priority: task.priority,
      maxAttempts: task.maxAttempts,
      requiresAck: task.requiresAck,
      deliverable: task.deliverable,
      ...patch,
      acceptanceCriteria: patchCriteria?.criteria ?? task.acceptanceCriteria,
    })
    // a scope patch replaces the scope: keep the project's repository when it names none (as createTask fills it)
    const project = this.projects.get(merged.project)
    if (parsedPatch.scope && project?.path && !merged.scope.repo) merged.scope = { ...merged.scope, repo: project.path }
    const mergedCriteria = criteriaFromRow(merged.acceptanceCriteria)
    const now = nowIso()
    const revision = task.revision + 1
    // The same handoff contract as createTask: a partial revision must not let
    // a task escape intake incomplete.
    const gaps = assessHandoff({ ...merged, id, acceptanceCriteria: mergedCriteria }, merged.role ? 'execute' : 'plan', {
      depExists: (d) => this.getTask(d) !== undefined,
    })
    // a draft stays parked however complete it gets: only its release
    // dispatches it (base pinned, target checked — intake.ts releaseDraft)
    const held = !opts.release && this.isDraft(id)
    const state: TaskState = gaps.length === 0 && !held ? 'tasked' : 'intake'
    this.db.transaction(() => {
      // Retire any active claims first: the work they fence belongs to a dead
      // revision. Mirrors releaseClaim, including the execute-attempt refund,
      // so the active-claim unique index can never block re-claiming the
      // revised task and the stale worker's token is dead.
      this.retireActiveClaims(id, 'task revised', 'task_revised', actor)
      // Checkpoints were recorded against the superseded spec: never resume from them.
      this.db.prepare(`DELETE FROM checkpoints WHERE task_id = ?`).run(id)
      this.db
        .prepare(
          `UPDATE tasks SET revision = ?, title = ?, outcome = ?, owner = ?, role = ?, verify_role = ?,
             acceptance_criteria = ?, scope = ?, deps = ?, context = ?, priority = ?, max_attempts = ?,
             requires_ack = ?, state = ?, verify_attempts = 0, blocked_reason = NULL, run_after = NULL, updated_at = ?,
             deliverable = ?
           WHERE id = ?`
        )
        .run(
          revision,
          merged.title,
          merged.outcome,
          merged.owner,
          merged.role ?? null,
          merged.verifyRole,
          J.str(mergedCriteria),
          J.str(merged.scope),
          J.str(merged.deps),
          J.str(merged.context),
          merged.priority,
          merged.maxAttempts,
          merged.requiresAck ? 1 : 0,
          state,
          now,
          merged.deliverable,
          id
        )
      this.db
        .prepare(`INSERT INTO task_revisions(task_id, revision, spec, reason, kind, created_at) VALUES(?,?,?,?,'spec',?)`)
        .run(id, revision, J.str({ ...merged, acceptanceCriteria: mergedCriteria }), reason, now)
      // an explicit revision supersedes the planned assignment: a later plan
      // may carry the revised one under the same key
      this.db.prepare(`UPDATE tasks SET plan_spec_hash = NULL WHERE id = ?`).run(id)
      this.event(id, EVENT.TASK_REVISED, actor, { revision, reason, state, ...(opts.eventData ?? {}) })
    }).immediate()
    return this.getTask(id)!
  }

  /**
   * Material changes (handoff.ts MATERIAL_FIELDS: outcome, acceptance
   * criteria, owner) need the accountable owner. A task with no owner yet may
   * have one recorded by whoever releases it.
   */
  private assertOwnerFor(task: Task, actor: string, change: { outcome?: string; owner?: string; acceptanceCriteria?: Criterion[] }): void {
    const changed = MATERIAL_FIELDS.filter((f) => {
      if (change[f] === undefined) return false
      return JSON.stringify(change[f]) !== JSON.stringify(task[f])
    })
    if (changed.length === 0 || task.owner.trim() === '' || actor === task.owner) return
    throw new HandoffAuthorityError(
      `${changed.join(', ')} of ${task.id} can only be changed by its owner ${task.owner}, not ${actor}`
    )
  }

  /**
   * The owner confirms acceptance criteria on a traceable revision (kind
   * 'criteria') WITHOUT discarding work: active claims, checkpoints and
   * deliveries are kept, and saved output is verified against the confirmed
   * criteria. This is how legacy work recorded without criteria reaches
   * verified closure. A task held for an incomplete handoff is released.
   */
  confirmCriteria(id: string, inputs: (string | Criterion)[], actor: string): Task | null {
    const task = this.getTask(id)
    if (!task || TERMINAL_STATES.includes(task.state)) return null
    const { criteria, unresolved } = normalizeCriteria(inputs, task.acceptanceCriteria, this.sourceCriteria(task.parentId))
    if (unresolved.length) throw new Error(`unknown source criterion reference: ${unresolved.join(', ')}`)
    if (criteria.length === 0) throw new Error('confirm at least one acceptance criterion')
    if (task.owner.trim() === '' || actor !== task.owner) {
      throw new HandoffAuthorityError(`acceptance criteria of ${id} can only be confirmed by its owner ${task.owner || '(none recorded)'}, not ${actor}`)
    }
    const revision = task.revision + 1
    const now = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE tasks SET acceptance_criteria = ?, revision = ?, updated_at = ? WHERE id = ?`)
        .run(J.str(criteria), revision, now, id)
      const spec = { ...task, acceptanceCriteria: criteria }
      this.db
        .prepare(`INSERT INTO task_revisions(task_id, revision, spec, reason, kind, created_at) VALUES(?,?,?,?,'criteria',?)`)
        .run(id, revision, J.str(spec), 'criteria confirmed by owner', now)
      this.event(id, EVENT.TASK_REVISED, actor, { revision, reason: 'criteria confirmed by owner', kind: 'criteria' })
      if (task.state === 'blocked' && task.blockedReason?.startsWith(HANDOFF_HOLD)) {
        const back: TaskState = this.latestDelivery(id) ? 'delivered' : 'tasked'
        this.setState(id, back, actor, 'blocked', { reason: 'criteria_confirmed' })
      } else if (task.state === 'intake' && this.handoffGaps({ ...task, acceptanceCriteria: criteria }).length === 0) {
        this.setState(id, 'tasked', actor, 'intake', { reason: 'criteria_confirmed' })
      }
    }).immediate()
    return this.getTask(id)!
  }

  /**
   * Hold work whose handoff is incomplete before anyone claims it. Queued
   * work (tasked / ready / planning) parks in 'intake'; delivered work with no
   * recorded criteria is blocked until its owner confirms them. Active work
   * (executing / verifying) is left running; its next step is held instead.
   * Returns the ids it held.
   */
  holdIncompleteHandoffs(actor = 'orchestrator'): string[] {
    const held: string[] = []
    for (const task of this.listTasks({ state: ['tasked', 'ready', 'planning', 'delivered'], limit: 2000 })) {
      const gaps = this.handoffGaps(task)
      if (gaps.length === 0) continue
      const summary = describeGaps(gaps)
      const who = gaps[0]!.resolver
      if (task.state === 'delivered') {
        const reason =
          `${HANDOFF_HOLD} ${summary}. Owner ${who} can resolve it. Next: ${gaps.map((g) => g.nextAction).join('; then ')}`
        if (this.transition(task.id, ['delivered'], 'blocked', actor, { blockedReason: reason, data: { reason: 'handoff_incomplete', gaps } })) {
          held.push(task.id)
        }
      } else if (this.transition(task.id, [task.state], 'intake', actor, { data: { reason: 'handoff_incomplete', gaps } })) {
        this.appendNote(task.id, actor, `${HANDOFF_HOLD} ${summary}. ${who} can resolve it. Next: ${gaps.map((g) => g.nextAction).join('; then ')}`)
        held.push(task.id)
      }
    }
    return held
  }

  /**
   * Retire every active claim on a task the way releaseClaim does: release the
   * claim, refund the execute attempt, append CLAIM_RELEASED, and record the
   * run. Shared by reviseTask / cancelTask / supersedeTask so a task can never
   * go terminal (or be re-specced) while leaving an active claim — and a live
   * worker's run — behind.
   */
  private retireActiveClaims(taskId: string, eventReason: string, runTransition: string, actor: string): void {
    const activeClaims = (
      this.db.prepare(`SELECT * FROM claims WHERE task_id = ? AND status = 'active'`).all(taskId) as Record<
        string,
        unknown
      >[]
    ).map(rowToClaim)
    for (const claim of activeClaims) {
      this.db.prepare(`UPDATE claims SET status = 'released' WHERE id = ?`).run(claim.id)
      if (claim.step === 'execute') {
        // a released execute attempt should not count against max_attempts
        this.db.prepare(`UPDATE tasks SET attempts = ? WHERE id = ?`).run(claim.attempt - 1, taskId)
      }
      this.event(taskId, EVENT.CLAIM_RELEASED, actor, { claimId: claim.id, reason: eventReason })
      this.recordRun(claim, null, 'released', runTransition, actor)
    }
  }

  cancelTask(id: string, actor: string, reason: string): Task | null {
    // One transaction: the transition to a terminal state and the retirement of
    // any active claims must be atomic, or purge could delete an active claim
    // out from under a live worker.
    let changed = false
    this.db.transaction(() => {
      const t = this.transition(id, TASK_LIVE_STATES, 'canceled', actor, { blockedReason: reason, data: { reason } })
      if (t) {
        this.retireActiveClaims(id, 'task canceled', 'task_canceled', actor)
        changed = true
      }
    }).immediate()
    return changed ? this.getTask(id)! : null
  }

  supersedeTask(id: string, byTaskId: string, actor: string): Task | null {
    // One transaction for the transition, its event, claim retirement, and the
    // pointer: a crash between them must never leave a terminal task without
    // superseded_by (or with an active claim).
    let changed = false
    this.db.transaction(() => {
      const t = this.transition(id, TASK_LIVE_STATES, 'superseded', actor, { data: { byTaskId } })
      if (t) {
        this.retireActiveClaims(id, 'task superseded', 'task_superseded', actor)
        this.db.prepare(`UPDATE tasks SET superseded_by = ? WHERE id = ?`).run(byTaskId, id)
        changed = true
      }
    }).immediate()
    return changed ? this.getTask(id)! : null
  }

  /** True when every dependency of the task has reached a satisfied state. */
  depsSatisfied(task: Task): boolean {
    for (const depId of task.deps) {
      const dep = this.getTask(depId)
      if (!dep || !DEP_SATISFIED_STATES.includes(dep.state)) return false
    }
    return true
  }

  /**
   * Read-only demand snapshot for the worker pool: the claims claimNext could
   * hand out right now, the distinct roles they would run as, and who
   * delivered each verify-claimable task. Mirrors claimNext's eligibility
   * semantics — run_after comparison, deps gating ready (planning is exempt),
   * active-claim detection via the claims table, optional project filter —
   * without the worker-specific guards (role match, pins, self-verification),
   * which depend on which worker asks. No transaction: a single consistent
   * read is enough for a scheduling hint.
   */
  demandSummary(project?: string): DemandSummary {
    const now = nowIso()
    const params: unknown[] = [now]
    let sql = `SELECT * FROM tasks WHERE state IN ('planning','ready','delivered')
      AND (run_after IS NULL OR run_after <= ?)`
    if (project != null) {
      sql += ` AND project = ?`
      params.push(project)
    }
    const candidates = (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToTask)
    const activeClaim = this.db.prepare(
      `SELECT 1 FROM claims WHERE task_id = ? AND step = ? AND status = 'active' LIMIT 1`
    )
    let executeClaimable = 0
    let verifyClaimable = 0
    const roles = new Set<string>()
    const verifyDeliverers: Record<string, string> = {}
    const items: ClaimCandidate[] = []
    const pins = new Map(this.listRolePins().map((p) => [p.name, p.version]))
    const item = (task: Task, step: 'execute' | 'verify', role: string, deliveredBy: string | null) =>
      items.push({ taskId: task.id, project: task.project, step, role, deliveredBy, pinnedVersion: pins.get(role) ?? null })
    for (const task of candidates) {
      // the same handoff contract claimNext enforces: incomplete work is not demand
      if (this.handoffGaps(task).length) continue
      if (task.state === 'delivered') {
        if (activeClaim.get(task.id, 'verify')) continue
        verifyClaimable += 1
        roles.add(task.verifyRole)
        const deliveredBy = this.latestDelivery(task.id)?.createdBy ?? null
        verifyDeliverers[task.id] = deliveredBy ?? ''
        item(task, 'verify', task.verifyRole, deliveredBy)
      } else {
        // deps gate real execution only: the planner can plan while deps run
        if (task.state === 'ready' && !this.depsSatisfied(task)) continue
        // a ready task with no role matches no worker's role list in claimNext
        const role = task.state === 'planning' ? PLANNER_ROLE : task.role
        if (!role) continue
        if (activeClaim.get(task.id, 'execute')) continue
        executeClaimable += 1
        roles.add(role)
        item(task, 'execute', role, null)
      }
    }
    // deliberately not project-filtered: a worker busy elsewhere is still busy
    const busyAgents = (
      this.db.prepare(`SELECT DISTINCT agent_id FROM claims WHERE status = 'active'`).all() as { agent_id: string }[]
    ).map((r) => r.agent_id)
    return { executeClaimable, verifyClaimable, rolesNeeded: [...roles], verifyDeliverers, busyAgents, items }
  }

  // -- claims ---------------------------------------------------------------

  /**
   * Atomically claim the next eligible step for one of the worker's roles.
   * Eligibility by state: ready→execute, planning→execute (planner role),
   * delivered→verify. All inside one transaction; the partial unique index on
   * active claims makes double-claims impossible.
   */
  claimNext(req: ClaimRequest): Assignment | null {
    const leaseMs = req.leaseMs ?? DEFAULT_LEASE_MS
    const now = nowIso()
    const roles = req.roles
    if (roles.length === 0) return null

    const claim = this.db.transaction((): Claim | null => {
      // PROJECT-MEMBERSHIP GUARD (authority.md §3.3): when the requesting agent
      // has a workers row that registered the projects it serves (workers.meta
      // `projects`), claims are bounded by that set. A request naming a project
      // outside the set is refused outright; a request with NO project is
      // scoped to the registered project(s) — single or several — and NOT to
      // all projects. An agentId with no workers row (tests, trusted CLI code)
      // keeps the old unrestricted behavior, as does a worker registered
      // without projects — but the HARNESS always passes its project(s) at
      // registration, so a real worker is always bounded. The claim-anything
      // form survives only for explicitly targeted claims (`req.taskId`, the
      // CLI's --task path).
      let projectScope: string[] | null = null
      const workerRow = this.db.prepare(`SELECT meta FROM workers WHERE id = ?`).get(req.agentId) as
        | { meta: string }
        | undefined
      if (workerRow) {
        const registered = J.parse<Record<string, unknown>>(workerRow.meta, {}).projects
        if (Array.isArray(registered) && registered.length > 0 && registered.every((p) => typeof p === 'string')) {
          if (req.project != null) {
            if (!registered.includes(req.project)) return null
          } else if (req.taskId == null) {
            projectScope = registered as string[]
          }
        }
      }

      // PIN GUARD (task-records.md §5.2, role-catalog.md §5): a pinned role is
      // claimable only when the worker's reported version matches the pin.
      // Checked per candidate (skip, don't throw — other candidates may be
      // claimable); the pin lookup is cached per role within this call.
      const pinCache = new Map<string, string | null>()
      const pinnedVersion = (name: string): string | null => {
        let v = pinCache.get(name)
        if (v === undefined) {
          const r = this.db.prepare(`SELECT version FROM role_pins WHERE name = ?`).get(name) as
            | { version: string }
            | undefined
          v = r?.version ?? null
          pinCache.set(name, v)
        }
        return v
      }

      const params: unknown[] = []
      const rolePh = roles.map(() => '?').join(',')
      const conds: string[] = []
      // execute: task routed to one of our roles
      conds.push(`(state = 'ready' AND role IN (${rolePh}))`)
      params.push(...roles)
      // planning: handled by the planner role
      if (roles.includes(PLANNER_ROLE)) conds.push(`(state = 'planning')`)
      // verify: delivered tasks whose verify_role is ours
      conds.push(`(state = 'delivered' AND verify_role IN (${rolePh}))`)
      params.push(...roles)

      let sql = `SELECT * FROM tasks WHERE (${conds.join(' OR ')})
        AND (run_after IS NULL OR run_after <= ?)`
      params.push(now)
      // Same nullish test as the membership guard above: an empty-string
      // project must be a real (unmatchable) filter, never an escape to
      // all-projects scope.
      if (req.project != null) {
        sql += ` AND project = ?`
        params.push(req.project)
      }
      if (req.taskId) {
        sql += ` AND id = ?`
        params.push(req.taskId)
      }
      if (projectScope) {
        sql += ` AND project IN (${projectScope.map(() => '?').join(',')})`
        params.push(...projectScope)
      }
      sql += ` ORDER BY priority DESC, created_at ASC`

      const candidates = (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToTask)
      for (const task of candidates) {
        const step: Step = task.state === 'delivered' ? 'verify' : 'execute'
        // deps gate real execution only: the planner can plan while deps run
        if (step === 'execute' && task.state !== 'planning' && !this.depsSatisfied(task)) continue
        const role =
          task.state === 'planning' ? PLANNER_ROLE : step === 'verify' ? task.verifyRole : (task.role as string)
        // ROLE, PIN and SELF-VERIFY GUARDS, shared with the worker pool
        // (eligibility.ts). Pin: a pinned role requires the worker's reported
        // version to equal the pin. Self-verify (authority.md §4.3): the agent
        // that recorded the latest delivery must not verify it. completeStep
        // records deliveries with created_by = actor ?? claim.agentId, and the
        // worker passes its own agentId as actor, so the comparison is
        // agentId-to-agentId. MaopConfig.allowSelfVerify (req.allowSelfVerify)
        // waives it; the waiver is recorded on the claim.created event.
        // Project membership is already enforced by the query above.
        const verdict = claimEligibility(
          {
            taskId: task.id,
            project: task.project,
            step,
            role,
            deliveredBy: step === 'verify' ? (this.latestDelivery(task.id)?.createdBy ?? null) : null,
            pinnedVersion: pinnedVersion(role),
          },
          { agentId: req.agentId, roles, roleVersions: req.roleVersions, allowSelfVerify: req.allowSelfVerify }
        )
        if (!verdict.ok) continue
        // ROLE CONFIGURATION: the assignment records the exact role version it
        // runs (pinned roles are checked against their pin above). A request
        // that reports no version for the role cannot claim it.
        if (!req.roleVersions?.[role]) continue
        // HANDOFF: incomplete work is never handed out (handoff.ts).
        if (this.handoffGaps(task, step === 'verify' ? 'verify' : task.state === 'planning' ? 'plan' : 'execute').length) continue
        const selfVerifyWaived = verdict.selfVerifyWaived

        // execute claims count against attempts; verify claims against the
        // task's own verify counter (so a failing verifier cannot loop forever)
        const attempt = step === 'execute' ? task.attempts + 1 : task.verifyAttempts + 1
        const attempts = step === 'execute' ? attempt : task.attempts
        const verifyAttempts = step === 'verify' ? attempt : task.verifyAttempts
        const toState: TaskState = step === 'verify' ? 'verifying' : 'executing'
        const fromState = task.state
        const moved = this.db
          .prepare(
            `UPDATE tasks SET state = ?, attempts = ?, verify_attempts = ?, updated_at = ? WHERE id = ? AND state = ?`
          )
          .run(toState, attempts, verifyAttempts, now, task.id, fromState)
        if (moved.changes === 0) continue

        const id = newId('c')
        const token = randomBytes(16).toString('hex')
        const expiresAt = new Date(Date.now() + leaseMs).toISOString()
        this.db
          .prepare(
            `INSERT INTO claims(id, task_id, revision, step, attempt, agent_id, role, role_version,
               token, status, claimed_at, expires_at, heartbeat_at)
             VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?)`
          )
          .run(id, task.id, task.revision, step, attempt, req.agentId, role, req.roleVersions?.[role] ?? null, token, now, expiresAt, now)
        this.event(task.id, EVENT.CLAIM_CREATED, req.agentId, {
          step,
          role,
          attempt,
          claimId: id,
          ...(selfVerifyWaived ? { selfVerifyWaived: true } : {}),
        })
        this.event(task.id, EVENT.TASK_STATE, req.agentId, { to: toState, from: [fromState] })
        return rowToClaim(
          this.db.prepare(`SELECT * FROM claims WHERE id = ?`).get(id) as Record<string, unknown>
        )
      }
      return null
    }).immediate()

    if (!claim) return null
    const task = this.getTask(claim.taskId)!
    return {
      claim,
      task,
      checkpoint: this.getCheckpoint(claim.taskId, claim.step),
      approvals: this.listDecisions({ taskId: claim.taskId, status: 'approved' }),
    }
  }

  private activeClaimByToken(token: string): Claim | null {
    const r = this.db.prepare(`SELECT * FROM claims WHERE token = ? AND status = 'active'`).get(token) as
      | Record<string, unknown>
      | undefined
    return r ? rowToClaim(r) : null
  }

  /** Renew the lease. Returns false when the claim is no longer active (stop working!). */
  heartbeatClaim(token: string, leaseMs = DEFAULT_LEASE_MS): boolean {
    const res = this.db
      .prepare(
        `UPDATE claims SET heartbeat_at = ?, expires_at = ? WHERE token = ? AND status = 'active' AND expires_at > ?`
      )
      .run(nowIso(), new Date(Date.now() + leaseMs).toISOString(), token, nowIso())
    return res.changes > 0
  }

  /** Record the runner's session id on the claim (for resume/audit). */
  setClaimSession(token: string, sessionId: string): boolean {
    return (
      this.db.prepare(`UPDATE claims SET session_id = ? WHERE token = ? AND status = 'active'`).run(sessionId, token)
        .changes > 0
    )
  }

  /**
   * Where a requeued execute claim's task goes. Planning work is claimed as an
   * execute step by the planner, and a planning task has no role — requeueing
   * it to 'ready' would strand it forever (claimNext's ready branch requires a
   * worker role, and the orchestrator tick never re-routes 'ready'). Send it
   * back to 'planning' instead.
   */
  private executeRequeueState(task: Task | undefined, claim: Claim): TaskState {
    return claim.role === PLANNER_ROLE || !task?.role ? 'planning' : 'ready'
  }

  /** Voluntarily release a claim (missing capability, shutdown). Task returns to its pre-claim state. */
  releaseClaim(token: string, actor: string, reason: string): boolean {
    let ok = false
    this.db.transaction(() => {
      const claim = this.activeClaimByToken(token)
      if (!claim) return
      this.db.prepare(`UPDATE claims SET status = 'released' WHERE id = ?`).run(claim.id)
      const task = this.getTask(claim.taskId)
      const back: TaskState =
        claim.step === 'verify' ? 'delivered' : claim.step === 'execute' ? this.executeRequeueState(task, claim) : 'verified'
      const from: TaskState = claim.step === 'verify' ? 'verifying' : 'executing'
      // a released attempt should not count against max_attempts
      this.db
        .prepare(`UPDATE tasks SET state = ?, attempts = ?, verify_attempts = ?, updated_at = ? WHERE id = ? AND state = ?`)
        .run(
          back,
          claim.step === 'execute' ? claim.attempt - 1 : (task?.attempts ?? claim.attempt),
          claim.step === 'verify' ? claim.attempt - 1 : (task?.verifyAttempts ?? 0),
          nowIso(),
          claim.taskId,
          from
        )
      this.event(claim.taskId, EVENT.CLAIM_RELEASED, actor, { claimId: claim.id, reason })
      this.recordRun(claim, null, 'released', reason, actor)
      ok = true
    }).immediate()
    return ok
  }

  /** Expire stale claims and requeue their tasks with checkpoints preserved. */
  reapExpiredClaims(actor = 'orchestrator'): number {
    const now = nowIso()
    let count = 0
    this.db.transaction(() => {
      const rows = (
        this.db.prepare(`SELECT * FROM claims WHERE status = 'active' AND expires_at <= ?`).all(now) as Record<
          string,
          unknown
        >[]
      ).map(rowToClaim)
      for (const claim of rows) {
        this.expireClaimAndRequeue(claim, actor)
        this.recordRun(claim, null, 'expired', 'lease_expired', actor)
        count += 1
      }
    }).immediate()
    return count
  }

  /**
   * Expire a claim and return its task to a claimable state (or fail it on the
   * final attempt). Shared by the reaper and by completeStep's fencing path so
   * a stale worker's late write can never orphan a task in executing/verifying.
   */
  private expireClaimAndRequeue(claim: Claim, actor: string): void {
    const now = nowIso()
    this.db.prepare(`UPDATE claims SET status = 'expired' WHERE id = ? AND status = 'active'`).run(claim.id)
    const task = this.getTask(claim.taskId)
    if (task) {
      if (claim.step === 'execute' && task.state === 'executing') {
        if (claim.attempt >= task.maxAttempts) {
          this.db
            .prepare(`UPDATE tasks SET state = 'failed', blocked_reason = ?, updated_at = ? WHERE id = ?`)
            .run(`lease expired on final attempt ${claim.attempt}`, now, task.id)
          this.event(task.id, EVENT.TASK_STATE, actor, { to: 'failed', from: ['executing'], reason: 'lease_expired' })
        } else {
          const backoff = this.backoffFor(claim.attempt)
          const back = this.executeRequeueState(task, claim)
          this.db
            .prepare(`UPDATE tasks SET state = ?, run_after = ?, updated_at = ? WHERE id = ?`)
            .run(back, backoff, now, task.id)
          this.event(task.id, EVENT.TASK_STATE, actor, { to: back, from: ['executing'], reason: 'lease_expired' })
        }
      } else if (claim.step === 'verify' && task.state === 'verifying') {
        if (claim.attempt >= task.maxAttempts) {
          // verification could not complete within the budget: a human decides
          this.db
            .prepare(`UPDATE tasks SET state = 'blocked', blocked_reason = ?, updated_at = ? WHERE id = ?`)
            .run(`verification could not complete after ${claim.attempt} attempts`, now, task.id)
          this.event(task.id, EVENT.TASK_STATE, actor, {
            to: 'blocked',
            from: ['verifying'],
            reason: 'verify_incomplete_final',
          })
        } else {
          this.db
            .prepare(`UPDATE tasks SET state = 'delivered', run_after = ?, updated_at = ? WHERE id = ?`)
            .run(this.backoffFor(claim.attempt), now, task.id)
          this.event(task.id, EVENT.TASK_STATE, actor, { to: 'delivered', from: ['verifying'], reason: 'lease_expired' })
        }
      }
    }
    this.event(claim.taskId, EVENT.CLAIM_EXPIRED, actor, { claimId: claim.id, agentId: claim.agentId })
  }

  listClaims(taskId: string): Claim[] {
    return (
      this.db.prepare(`SELECT * FROM claims WHERE task_id = ? ORDER BY claimed_at ASC`).all(taskId) as Record<
        string,
        unknown
      >[]
    ).map(rowToClaim)
  }

  private backoffFor(attempt: number): string {
    const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(attempt - 1, 0), BACKOFF_CAP_MS)
    const jitter = Math.floor(Math.random() * base * 0.2)
    return new Date(Date.now() + base + jitter).toISOString()
  }

  // -- checkpoints ------------------------------------------------------------

  /** Fenced: only the current claim holder may write a checkpoint. */
  saveCheckpoint(token: string, data: unknown): boolean {
    let ok = false
    this.db.transaction(() => {
      const claim = this.activeClaimByToken(token)
      if (!claim || claim.expiresAt <= nowIso()) return
      this.db
        .prepare(
          `INSERT INTO checkpoints(task_id, step, data, claim_token, updated_at) VALUES(?,?,?,?,?)
           ON CONFLICT(task_id, step) DO UPDATE SET data = excluded.data, claim_token = excluded.claim_token, updated_at = excluded.updated_at`
        )
        .run(claim.taskId, claim.step, J.str(data), token, nowIso())
      this.event(claim.taskId, EVENT.CHECKPOINT_SAVED, claim.agentId, { step: claim.step })
      ok = true
    }).immediate()
    return ok
  }

  getCheckpoint(taskId: string, step: Step): unknown | null {
    const r = this.db.prepare(`SELECT data FROM checkpoints WHERE task_id = ? AND step = ?`).get(taskId, step) as
      | { data: string }
      | undefined
    return r ? J.parse(r.data, null) : null
  }

  // -- step completion (the fenced write that advances the lifecycle) ----------

  completeStep(token: string, outcomeInput: WorkerOutcome, actor?: string, opts: { planning?: PlanningLimits } = {}): CompleteResult {
    const limits = opts.planning ?? DEFAULT_PLANNING
    const parsed = WorkerOutcomeSchema.safeParse(outcomeInput)
    if (!parsed.success) return { ok: false, reason: 'invalid_outcome', detail: parsed.error.message }
    const outcome = parsed.data

    return this.db.transaction((): CompleteResult => {
      const claim = this.activeClaimByToken(token)
      if (!claim) return { ok: false, reason: 'stale_token' }
      if (claim.expiresAt <= nowIso()) {
        // fencing: this lease is dead. Expire AND requeue here — the reaper only
        // sees active claims, so leaving the task behind would orphan it.
        this.expireClaimAndRequeue(claim, claim.agentId)
        this.recordRun(claim, outcome, 'stale', 'stale_discarded', claim.agentId)
        return { ok: false, reason: 'lease_expired' }
      }
      const task = this.getTask(claim.taskId)
      const who = actor ?? claim.agentId
      if (!task) {
        // retire the claim: an active claim for a missing task can only block
        this.db.prepare(`UPDATE claims SET status = 'released' WHERE id = ?`).run(claim.id)
        this.event(claim.taskId, EVENT.CLAIM_RELEASED, who, { claimId: claim.id, reason: 'task missing' })
        this.recordRun(claim, outcome, 'stale', 'bad_state', who)
        return { ok: false, reason: 'bad_state', detail: 'task missing' }
      }
      const expectedState: TaskState = claim.step === 'verify' ? 'verifying' : 'executing'
      if (task.state !== expectedState) {
        // The task moved on without this claim (canceled, revised, …). Retire
        // the claim here: leaving it 'active' would block every future claim
        // on this task+step via the active-claim unique index until the reaper
        // happens to expire it.
        this.db.prepare(`UPDATE claims SET status = 'released' WHERE id = ?`).run(claim.id)
        this.event(claim.taskId, EVENT.CLAIM_RELEASED, who, { claimId: claim.id, reason: `task is ${task.state}` })
        this.recordRun(claim, outcome, 'stale', 'bad_state', who)
        return { ok: false, reason: 'bad_state', detail: `task is ${task.state}` }
      }

      this.db.prepare(`UPDATE claims SET status = 'completed' WHERE id = ?`).run(claim.id)
      if (outcome.usage?.sessionId) {
        this.db.prepare(`UPDATE claims SET session_id = ? WHERE id = ?`).run(outcome.usage.sessionId, claim.id)
      }

      const transition = claim.step === 'verify'
        ? this.completeVerify(claim, task, outcome, who)
        : this.completeExecute(claim, task, outcome, who, limits)
      this.recordRun(claim, outcome, outcome.status, transition, who)
      return { ok: true, task: this.getTask(task.id)!, transition }
    }).immediate()
  }

  private setState(taskId: string, to: TaskState, who: string, from: TaskState, extra: Record<string, unknown> = {}, cols: { blockedReason?: string | null; runAfter?: string | null } = {}): void {
    this.db
      .prepare(`UPDATE tasks SET state = ?, blocked_reason = ?, run_after = ?, updated_at = ? WHERE id = ?`)
      .run(to, cols.blockedReason ?? null, cols.runAfter ?? null, nowIso(), taskId)
    this.event(taskId, EVENT.TASK_STATE, who, { to, from: [from], ...extra })
  }

  private completeExecute(claim: Claim, task: Task, outcome: ParsedWorkerOutcome, who: string, limits: PlanningLimits = DEFAULT_PLANNING): string {
    const from: TaskState = 'executing'
    switch (outcome.status) {
      case 'delivered': {
        const isPlanning = claim.role === PLANNER_ROLE && outcome.plan
        if (isPlanning && outcome.plan) return this.applyPlan(claim, task, outcome, who, limits)
        const versionProblems = checkDeliveryVersion(outcome.artifact ?? { kind: 'none' }, outcome.checks)
        if (versionProblems.length) {
          return this.completeExecute(claim, task, { ...outcome, status: 'failed', notes: `delivery rejected: ${versionProblems.join('; ')}` }, who, limits)
        }
        this.recordDelivery(claim, outcome, who, { rollUp: true })
        // the step completed: its resume checkpoint is obsolete, and the new
        // delivery gets a fresh verification budget
        this.db.prepare(`DELETE FROM checkpoints WHERE task_id = ? AND step = 'execute'`).run(task.id)
        this.db.prepare(`UPDATE tasks SET verify_attempts = 0 WHERE id = ?`).run(task.id)
        this.setState(task.id, 'delivered', who, from)
        return 'delivered'
      }
      case 'blocked': {
        this.setState(task.id, 'blocked', who, from, { blocker: outcome.blocker ?? null }, { blockedReason: outcome.blocker?.reason ?? outcome.notes ?? 'blocked' })
        return 'blocked'
      }
      case 'awaiting_approval': {
        const req = outcome.approval ?? { title: `Approval needed: ${task.title}`, description: outcome.notes ?? '', kind: 'decision' as const, payload: null }
        this.createDecision({ taskId: task.id, kind: req.kind, title: req.title, description: req.description, payload: req.payload, requestedBy: who })
        this.setState(task.id, 'awaiting_approval', who, from)
        return 'awaiting_approval'
      }
      case 'scope_mismatch': {
        // preserve the original assignment; return the work for routing (principle 6)
        this.db
          .prepare(`UPDATE tasks SET state = 'planning', attempts = ?, updated_at = ? WHERE id = ?`)
          .run(claim.attempt - 1, nowIso(), task.id)
        this.event(task.id, EVENT.TASK_STATE, who, { to: 'planning', from: [from], reason: 'scope_mismatch', detail: outcome.notes ?? null })
        return 'scope_mismatch'
      }
      case 'failed': {
        if (claim.attempt >= task.maxAttempts) {
          this.setState(task.id, 'failed', who, from, { attempts: claim.attempt }, { blockedReason: outcome.notes ?? 'failed' })
          return 'failed'
        }
        const back = this.executeRequeueState(task, claim)
        this.setState(task.id, back, who, from, { retry: true, attempt: claim.attempt }, { runAfter: this.backoffFor(claim.attempt) })
        return 'retry'
      }
    }
  }

  /**
   * Apply a planner's plan to `task`, idempotently (task-records.md §6.2).
   * Children are matched to existing ones by plan key. An identical replay
   * changes nothing and is recorded as replayed. A changed assignment under
   * an existing key rejects the whole plan: the child needs an explicit
   * revision, or a replacement under a new key. New children must pass the
   * handoff contract, inherit the root's pinned source references, and are
   * created upstream-first so each is born with its deps. Runs inside
   * completeStep's transaction.
   */
  private applyPlan(claim: Claim, task: Task, outcome: ParsedWorkerOutcome, who: string, limits: PlanningLimits): string {
    const plan = outcome.plan!
    const from: TaskState = 'executing'
    const size = plan.assessment?.size ?? 'unstated'
    const closing = resolvedClosing(plan)
    const planHash = hashJson({ size, role: plan.role ?? null, parent: plan.parent ?? null, children: plan.children })
    const record = (status: PlanRecord['status'], children: PlanRecord['children'], stopReason: string | null = null) =>
      this.db
        .prepare(
          `INSERT INTO plans(id, task_id, revision, attempt, size, rationale, status, plan_hash, children, stop_reason, created_by, created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(newId('pl'), task.id, task.revision, claim.attempt, size, plan.assessment?.rationale ?? '', status, planHash, J.str(children), stopReason, who, nowIso())
    const backToTasked = (fields: { deps?: string[]; role?: string | null; closing?: string | null }) => {
      // refund the execute attempt: planning rounds must not consume the
      // execution retry budget (mirrors releaseClaim and scope_mismatch)
      this.db
        .prepare(
          `UPDATE tasks SET deps = ?, role = ?, closing = ?, deliverable = ?, state = 'tasked', attempts = ?, run_after = NULL, blocked_reason = NULL, updated_at = ? WHERE id = ?`
        )
        .run(
          J.str(fields.deps ?? task.deps),
          fields.role === undefined ? (task.role ?? null) : fields.role,
          fields.closing === undefined ? task.closing : fields.closing,
          plan.deliverable?.trim() || task.deliverable,
          claim.attempt - 1,
          nowIso(),
          task.id
        )
      this.db.prepare(`DELETE FROM checkpoints WHERE task_id = ? AND step = 'execute'`).run(task.id)
    }

    const existing = new Map(this.listTasks({ parentId: task.id, limit: 2000 }).map((c) => [c.planKey ?? c.title, c]))

    // An identical replay of a plan already applied at this revision changes nothing.
    const applied = this.listPlans(task.id).filter((p) => p.status === 'applied' && p.revision === task.revision)
    if (applied.some((p) => p.planHash === planHash)) {
      record('replayed', plan.children.map((c) => ({ key: planChildKey(c), taskId: existing.get(planChildKey(c))?.id ?? '', reused: true })))
      backToTasked({})
      this.event(task.id, EVENT.TASK_STATE, who, { to: 'tasked', from: [from], plan: true, replayed: true })
      return 'replayed'
    }

    // A key already in the tree names the same assignment, or the plan is rejected.
    const changed: string[] = []
    for (const c of plan.children) {
      const prior = existing.get(planChildKey(c))
      const priorHash = prior?.planKey ? this.planSpecHashOf(prior.id) : null
      if (prior && priorHash && priorHash !== hashJson(c)) {
        changed.push(
          `key "${planChildKey(c)}" already names ${prior.id} '${prior.title}', and this plan changes its assignment. ` +
            `Revise that child explicitly (maop task revise ${prior.id} --file patch.json) or replace it under a new key`
        )
      }
    }
    if (changed.length) return this.rejectPlan(claim, task, who, changed)

    const fresh = plan.children.filter((c) => !existing.has(planChildKey(c)))
    // a task that will execute (single, or combine) needs an expected deliverable
    const willExecute = (closing?.mode === 'combine') || (!closing && plan.role)
    const deliverable = plan.deliverable?.trim() || task.deliverable
    if (willExecute && !deliverable) {
      return this.rejectPlan(claim, task, who, [
        `'${task.title}': this plan has the task executed by a role, so it must state "deliverable" (the expected artifact)`,
      ])
    }

    // Stop conditions: the branch stops, the rest of the tree keeps moving.
    const stop = (limit: string, why: string, unresolved: string[]): string => {
      const reason =
        `Planning stopped: ${limit}. ${why}` +
        (unresolved.length ? ` Unresolved: ${unresolved.map((t) => `'${t}'`).join(', ')}.` : '') +
        ` Unblock: ${
          limit.startsWith('planning.')
            ? `raise ${limit.replace(/ .*/, '')} in maop.config.json, then run \`maop task replan ${task.id}\`; or revise the brief so it can be planned into executable tasks.`
            : `revise the brief so it can be planned into executable tasks, then run \`maop task replan ${task.id}\`.`
        }`
      record('stopped', [], reason)
      this.db.prepare(`UPDATE tasks SET attempts = ? WHERE id = ?`).run(claim.attempt - 1, task.id)
      this.setState(task.id, 'blocked', who, from, { reason: 'planning_stopped' }, { blockedReason: reason })
      return 'plan_stopped'
    }
    // a stop is not a planning round: raising the limit after a stop unblocks
    const rounds = applied.length
    if (rounds >= limits.maxPlanningRounds) {
      return stop(`planning.maxPlanningRounds (${limits.maxPlanningRounds})`, `This task has had ${rounds} distinct planning rounds at revision ${task.revision}.`, fresh.map((c) => c.title))
    }
    const level = this.depthOf(task) + 1
    if (fresh.length && level > limits.maxDepth) {
      return stop(
        `planning.maxDepth (${limits.maxDepth}) exceeded at level ${level}`,
        'This task sits at the deepest planning level and cannot be planned further.',
        fresh.map((c) => c.title)
      )
    }
    const briefs = fresh.filter((c) => childKind(c) === 'brief')
    if (briefs.length && level >= limits.maxDepth) {
      return stop(
        `planning.maxDepth (${limits.maxDepth}) reached at level ${level}`,
        'A brief created here could not get its own planning pass.',
        briefs.map((c) => c.title)
      )
    }
    const used = this.descendants(this.rootOf(task.id).id).length
    if (used + fresh.length > limits.maxTasksPerIntake) {
      return stop(
        `planning.maxTasksPerIntake (${limits.maxTasksPerIntake})`,
        `This intake already has ${used} generated briefs and tasks, and the plan adds ${fresh.length}.`,
        fresh.map((c) => c.title)
      )
    }
    const sameClosing = closing ? closing.mode === task.closing && (closing.mode !== 'combine' || closing.role === task.role) : (plan.role ?? null) === (task.role ?? null)
    const listed = new Set(plan.children.map((c) => planChildKey(c)))
    const dropsDead = [...existing.entries()].some(
      ([k, c]) => !listed.has(k) && task.deps.includes(c.id) && (c.state === 'canceled' || c.state === 'superseded' || c.state === 'failed')
    )
    if (applied.length > 0 && fresh.length === 0 && sameClosing && !dropsDead) {
      return stop('the replan makes no progress', 'It creates no new child and changes nothing about how this task closes.', [])
    }

    const rootDocs = this.rootOf(task.id).context.filter((r) => r.startsWith('doc:'))
    // children inherit the pinned source PRD, and the parent's accountable
    // owner: authority over the branch is not the planner's to assign
    const withSources = (c: (typeof fresh)[number]) => ({ ...c, owner: task.owner || c.owner, context: [...new Set([...c.context, ...rootDocs])] })
    const rejected = this.planHandoffProblems(task, fresh.map(withSources))
    if (rejected.length) return this.rejectPlan(claim, task, who, rejected)

    // dependencies first, so a child is born with its sibling deps: it can
    // never be routed or claimed in a state where they are missing
    const idByKey = new Map([...existing].map(([k, t]) => [k, t.id]))
    const children: PlanRecord['children'] = []
    for (const i of orderPlanChildren(plan.children, new Set(existing.keys()))) {
      const spec = plan.children[i]!
      const key = planChildKey(spec)
      const prior = existing.get(key)
      if (prior) {
        children[i] = { key, taskId: prior.id, reused: true }
        continue
      }
      const { key: _k, dependsOn, requirements, kind: _kind, ...childSpec } = withSources(spec)
      const deps = [...new Set([...childSpec.deps, ...dependsOn.map((k) => idByKey.get(k)!)])]
      const child = this.createTask(
        { ...childSpec, deps, parentId: task.id, project: childSpec.project ?? task.project },
        who,
        { requirements, planKey: key, planSpecHash: hashJson(spec) }
      )
      idByKey.set(key, child.id)
      children[i] = { key, taskId: child.id, reused: false }
    }
    const childIds = children.map((c) => c.taskId)
    record('applied', children)
    // A child that can no longer finish and that this plan does not list is
    // dropped from the parent's deps: replacing it under a new key recovers.
    const retired = new Set(
      [...existing.values()]
        .filter((c) => (c.state === 'canceled' || c.state === 'superseded' || c.state === 'failed') && !childIds.includes(c.id))
        .map((c) => c.id)
    )
    const keptDeps = task.deps.filter((d) => !retired.has(d))
    backToTasked(
      closing
        ? { deps: [...new Set([...keptDeps, ...childIds])], role: closing.mode === 'combine' ? closing.role : null, closing: closing.mode }
        : { role: plan.role ?? task.role ?? null, closing: null }
    )
    this.event(task.id, EVENT.TASK_STATE, who, {
      to: 'tasked',
      from: [from],
      plan: true,
      size,
      children: childIds,
      reused: children.filter((c) => c.reused).map((c) => c.taskId),
    })
    if (outcome.artifact) this.recordDelivery(claim, outcome, who)
    return 'planned'
  }

  /**
   * Assemble a parent's delivery from the exact verified versions of its
   * children, without an execution agent (closing 'assemble'). The delivery
   * links every child's verified version and is then verified independently
   * against the parent's own criteria, like any other. Null unless the task is
   * an assemble parent in 'tasked' whose children are all verified.
   */
  assembleParent(taskId: string, actor = 'orchestrator'): Task | null {
    let done = false
    this.db.transaction(() => {
      const task = this.getTask(taskId)
      if (!task || task.state !== 'tasked' || task.closing !== 'assemble' || !this.depsSatisfied(task)) return
      const links = this.childLinks(task.id)
      const children = this.listTasks({ parentId: task.id, limit: 2000 }).filter((c) => task.deps.includes(c.id))
      if (links.length !== children.length || links.length === 0) return
      // code children in a repository project are integrated on a branch, not
      // concatenated as text (the orchestrator's integration loop records it)
      if (this.git.needsIntegration(task)) return
      const attempt = this.listDeliveries(task.id).length + 1
      // The assembled result is a real artifact: the exact verified child
      // versions, in plan order, so the parent's own criteria can be checked
      // against it. Built only from the linked deliveries.
      const sections = links.map((l) => {
        const d = this.getDelivery(l.deliveryId)!
        const body =
          d.artifact.content ??
          (d.artifact.kind === 'git' ? `Commit ${d.artifact.commit}${d.artifact.branch ? ` on ${d.artifact.branch}` : ''}${d.artifact.repo ? ` in ${d.artifact.repo}` : ''}.` : d.artifact.summary)
        return `## ${l.title}\n\n_Verified delivery ${l.deliveryId} of task ${l.taskId} (attempt ${l.attempt})._\n\n${body.trim()}`
      })
      const artifact = {
        kind: 'text' as const,
        summary: `Assembled from ${links.length} verified child outputs`,
        content: `# ${task.title}\n\nAssembled from ${links.length} verified child outputs.\n\n${sections.join('\n\n')}\n`,
        links,
      }
      this.db
        .prepare(
          `INSERT INTO deliveries(id, task_id, revision, attempt, artifact, checks, unresolved, evidence, created_by, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`
        )
        .run(newId('d'), task.id, task.revision, attempt, J.str(artifact), '[]', '[]', 'assembled by MAOP from the verified child outputs', ASSEMBLER, nowIso())
      this.event(task.id, EVENT.DELIVERY_RECORDED, ASSEMBLER, { attempt, artifactKind: 'text', summary: artifact.summary, assembled: true })
      this.db.prepare(`UPDATE tasks SET verify_attempts = 0 WHERE id = ?`).run(task.id)
      this.setState(task.id, 'delivered', actor, 'tasked', { assembled: true })
      done = true
    }).immediate()
    return done ? this.getTask(taskId)! : null
  }

  private planSpecHashOf(taskId: string): string | null {
    const r = this.db.prepare(`SELECT plan_spec_hash FROM tasks WHERE id = ?`).get(taskId) as { plan_spec_hash: string | null } | undefined
    return r?.plan_spec_hash ?? null
  }

  /**
   * Send a planned task back to planning, keeping its work tree: the next
   * plan reuses children by key. For the owner after a stop, or to add work
   * a parent's own criteria showed missing. Null when the task has never been
   * planned, is terminal, or has a step running.
   */
  requestReplan(taskId: string, actor: string, reason: string): Task | null {
    const task = this.getTask(taskId)
    if (!task || TERMINAL_STATES.includes(task.state)) return null
    if (this.listPlans(taskId).length === 0 && this.listTasks({ parentId: taskId, limit: 1 }).length === 0) return null
    // the accountable owner directs replanning; a pending decision is resolved, not bypassed
    if (task.owner.trim() && actor !== task.owner) return null
    let moved: Task | null = null
    this.db.transaction(() => {
      moved = this.transition(taskId, ['tasked', 'ready', 'blocked', 'delivered', 'intake'], 'planning', actor, {
        data: { replan: true, reason },
      })
      // a new planning round is a new chance: fresh attempt and verify budgets
      if (moved) this.db.prepare(`UPDATE tasks SET attempts = 0, verify_attempts = 0 WHERE id = ?`).run(taskId)
    }).immediate()
    return moved ? this.getTask(taskId)! : null
  }

  /** Why `actor` may not replan `taskId`, naming who can; null when allowed. */
  replanRefusal(taskId: string, actor: string): string | null {
    const task = this.getTask(taskId)
    if (!task) return `no task ${taskId}`
    if (TERMINAL_STATES.includes(task.state)) return `${taskId} is ${task.state}`
    if (task.owner.trim() && actor !== task.owner) return `only the owner ${task.owner} can replan ${taskId}`
    if (task.state === 'awaiting_approval') return `${taskId} is waiting on a decision; resolve it first`
    if (task.state === 'executing' || task.state === 'verifying') return `${taskId} has a step running; wait for it`
    if (this.listPlans(taskId).length === 0 && this.listTasks({ parentId: taskId, limit: 1 }).length === 0) return `${taskId} has never been planned`
    return null
  }

  /** Handoff problems of a plan's children, one line per incomplete child; empty when every child is complete. */
  private planHandoffProblems(task: Task, children: readonly TaskSpecInput[]): string[] {
    const resolveRef = this.sourceCriteria(task.id)
    const problems: string[] = []
    for (const child of children) {
      const parsed = TaskSpecInputSchema.parse({ ...child, project: child.project ?? task.project })
      const { criteria, unresolved } = normalizeCriteria(parsed.acceptanceCriteria, [], resolveRef)
      const gaps = assessHandoff({ ...parsed, acceptanceCriteria: criteria }, parsed.role ? 'execute' : 'plan', {
        // a child's deps are wired from dependsOn after creation; plain deps must exist already
        depExists: (d) => this.getTask(d) !== undefined,
      })
      const lines = [
        ...unresolved.map((r) => `acceptanceCriteria: unknown source criterion ${r}`),
        ...gaps.map((g) => `${g.field}: ${g.message}`),
      ]
      if (lines.length) problems.push(`'${parsed.title}': ${lines.join('; ')}`)
    }
    return problems
  }

  /** A plan with an incomplete child: nothing is created; the planning attempt fails and retries (or fails finally). */
  private rejectPlan(claim: Claim, task: Task, who: string, problems: string[]): string {
    const notes = `plan rejected, handoff incomplete for ${problems.join(' | ')}`
    this.appendNote(task.id, who, notes)
    if (claim.attempt >= task.maxAttempts) {
      this.setState(task.id, 'failed', who, 'executing', { reason: 'plan_rejected' }, { blockedReason: notes })
      return 'failed'
    }
    this.setState(task.id, 'planning', who, 'executing', { reason: 'plan_rejected', retry: true }, { runAfter: this.backoffFor(claim.attempt) })
    return 'plan_rejected'
  }

  /** The exact version under verification, and why it is stale (if it is). */
  private verificationSubject(task: Task): { subject: VerificationSubject | null; stale: string | null } {
    const delivery = this.latestDelivery(task.id)
    if (!delivery) return { subject: null, stale: 'there is no delivery to verify' }
    const content = delivery.artifact.content
    const subject: VerificationSubject = {
      deliveryId: delivery.id,
      revision: delivery.revision,
      attempt: delivery.attempt,
      kind: delivery.artifact.kind,
      contentSha256: content !== undefined ? createHash('sha256').update(content).digest('hex') : null,
      commit: delivery.artifact.kind === 'git' ? (delivery.artifact.commit ?? null) : null,
      checks: delivery.artifact.kind === 'git' ? delivery.checks : [],
    }
    // A material (spec) revision after the delivery makes it evidence of a dead spec.
    const later = this.db
      .prepare(`SELECT revision FROM task_revisions WHERE task_id = ? AND revision > ? AND kind = 'spec' LIMIT 1`)
      .get(task.id, delivery.revision) as { revision: number } | undefined
    return { subject, stale: later ? `delivery ${delivery.id} is stale: it predates spec revision ${later.revision}` : null }
  }

  private completeVerify(claim: Claim, task: Task, outcome: ParsedWorkerOutcome, who: string): string {
    const from: TaskState = 'verifying'
    const verification = outcome.verification
    if (outcome.status === 'delivered' && verification) {
      // The verification counts only as evidence about THIS delivery against
      // THESE recorded criteria: one result with evidence per criterion, no
      // invented criteria, nothing stale.
      const { subject, stale } = this.verificationSubject(task)
      const { problems, matched } = checkVerification(task.acceptanceCriteria, verification.criteria, verification.verdict)
      if (stale) problems.unshift(stale)
      if (problems.length) {
        this.appendNote(task.id, who, `verification not accepted: ${problems.join('; ')}`)
        return this.verifyRetry(task, who, from)
      }
      this.db
        .prepare(`INSERT INTO verifications(id, task_id, delivery_id, verdict, criteria, evidence, created_by, created_at, subject) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(
          newId('v'),
          task.id,
          subject!.deliveryId,
          verification.verdict,
          J.str(matched.map(({ id, criterion, status, evidence }) => ({ id, criterion, status, evidence }))),
          verification.evidence ?? null,
          who,
          nowIso(),
          J.str(subject)
        )
      this.event(task.id, EVENT.VERIFICATION_RECORDED, who, { verdict: verification.verdict })
      if (verification.verdict === 'pass') {
        this.db.prepare(`DELETE FROM checkpoints WHERE task_id = ? AND step = 'verify'`).run(task.id)
        this.setState(task.id, 'verified', who, from)
        return 'verified'
      }
      if (task.closing === 'assemble' || (task.closing === 'combine' && task.attempts >= task.maxAttempts)) {
        // Every child passed, yet the parent's own criteria are unmet: the
        // parent stays open until the missing work is added (replan) or the
        // parent is revised. Reassembling the same children cannot change it.
        const unmet = matched.filter((r) => r.status !== 'pass').map((r) => `${r.id} ${r.criterion}`)
        this.setState(task.id, 'blocked', who, from, { reason: 'parent_criteria_unmet' }, {
          blockedReason:
            `Parent criteria unmet: ${unmet.join('; ')}. Every child passed; revise the parent or replan to add the missing work ` +
            `(maop task replan ${task.id}).`,
        })
        return 'parent_open'
      }
      if (task.attempts >= task.maxAttempts) {
        this.setState(task.id, 'failed', who, from, { reason: 'verification_failed_final' }, { blockedReason: 'verification failed on final attempt' })
        return 'failed'
      }
      this.setState(task.id, 'ready', who, from, { reason: 'verification_failed' }, { runAfter: this.backoffFor(task.attempts) })
      return 'rework'
    }
    if (outcome.status === 'blocked') {
      this.setState(task.id, 'blocked', who, from, {}, { blockedReason: outcome.blocker?.reason ?? 'verification blocked' })
      return 'blocked'
    }
    return this.verifyRetry(task, who, from)
  }

  /**
   * The verification attempt did not conclude (failed runner, or a result
   * that cannot count). Capped and backed off like execute retries — without
   * a cap, a verifier whose runner deterministically errors would hot-loop
   * the task forever.
   */
  private verifyRetry(task: Task, who: string, from: TaskState): string {
    if (task.verifyAttempts >= task.maxAttempts) {
      this.setState(
        task.id,
        'blocked',
        who,
        from,
        { reason: 'verify_incomplete_final' },
        { blockedReason: `verification could not complete after ${task.verifyAttempts} attempts` }
      )
      return 'verify_blocked'
    }
    this.setState(task.id, 'delivered', who, from, { reason: 'verify_incomplete' }, { runAfter: this.backoffFor(task.verifyAttempts) })
    return 'verify_retry'
  }

  /**
   * One runs row per finished agent run (completed, stale, released, expired).
   * Called inside the surrounding transaction at every point a claim ends.
   */
  private recordRun(
    claim: Claim,
    outcome: ParsedWorkerOutcome | null,
    outcomeStatus: string,
    transition: string | null,
    who: string
  ): void {
    const usage = outcome?.usage
    const durationMs = Math.max(0, Date.now() - Date.parse(claim.claimedAt))
    this.db
      .prepare(
        `INSERT INTO runs(id, task_id, claim_id, step, role, role_version, agent_id, runner, model,
           input_tokens, output_tokens, cost_usd, turns, duration_ms, outcome_status, transition, session_id, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        newId('r'),
        claim.taskId,
        claim.id,
        claim.step,
        claim.role,
        claim.roleVersion,
        claim.agentId,
        usage?.runner ?? null,
        usage?.model ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.costUsd ?? null,
        usage?.numTurns ?? null,
        durationMs,
        outcomeStatus,
        transition,
        usage?.sessionId ?? claim.sessionId,
        nowIso()
      )
    this.event(claim.taskId, EVENT.RUN_RECORDED, who, {
      role: claim.role,
      step: claim.step,
      outcomeStatus,
      transition,
      costUsd: usage?.costUsd ?? null,
      model: usage?.model ?? null,
    })
  }

  /**
   * One link per planned child of `taskId`, to the delivery the child's latest
   * passing verification checked: the exact verified version.
   */
  private childLinks(taskId: string): ArtifactLink[] {
    const links: ArtifactLink[] = []
    const deps = new Set(this.getTask(taskId)?.deps ?? [])
    for (const child of this.listTasks({ parentId: taskId, limit: 2000 }).filter((c) => deps.has(c.id))) {
      const passing = this.listVerifications(child.id).filter((v) => v.verdict === 'pass' && v.deliveryId).at(-1)
      const delivery = passing ? this.getDelivery(passing.deliveryId!) : undefined
      if (!passing || !delivery) continue
      links.push({
        taskId: child.id,
        title: child.title,
        deliveryId: delivery.id,
        verificationId: passing.id,
        revision: delivery.revision,
        attempt: delivery.attempt,
        summary: delivery.artifact.summary,
        href: `/api/deliveries/${delivery.id}`,
      })
    }
    return links
  }

  private recordDelivery(claim: Claim, outcome: ParsedWorkerOutcome, who: string, opts: { rollUp?: boolean } = {}): void {
    // links are the store's to write: drop any the agent supplied, then add the
    // children's verified versions when this delivery closes out a parent
    const { links: _ignored, ...reported } = outcome.artifact ?? { kind: 'none' as const, summary: outcome.notes ?? 'no artifact reported' }
    const links = opts.rollUp ? this.childLinks(claim.taskId) : []
    const artifact = links.length ? { ...reported, links } : reported
    this.db
      .prepare(`INSERT INTO deliveries(id, task_id, revision, attempt, artifact, checks, unresolved, evidence, created_by, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(newId('d'), claim.taskId, claim.revision, claim.attempt, J.str(artifact), J.str(outcome.checks), J.str(outcome.unresolved), outcome.evidence ?? null, who, nowIso())
    this.event(claim.taskId, EVENT.DELIVERY_RECORDED, who, { attempt: claim.attempt, artifactKind: artifact.kind, summary: artifact.summary })
  }

  getDelivery(id: string): Delivery | undefined {
    const r = this.db.prepare(`SELECT * FROM deliveries WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    return r ? this.rowToDelivery(r) : undefined
  }

  latestDelivery(taskId: string): Delivery | undefined {
    const r = this.db
      .prepare(`SELECT * FROM deliveries WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(taskId) as Record<string, unknown> | undefined
    return r ? this.rowToDelivery(r) : undefined
  }

  listDeliveries(taskId: string): Delivery[] {
    return (
      this.db.prepare(`SELECT * FROM deliveries WHERE task_id = ? ORDER BY created_at ASC`).all(taskId) as Record<string, unknown>[]
    ).map((r) => this.rowToDelivery(r))
  }

  private rowToDelivery(r: Record<string, unknown>): Delivery {
    return {
      id: r.id as string,
      taskId: r.task_id as string,
      revision: r.revision as number,
      attempt: r.attempt as number,
      artifact: J.parse(r.artifact as string, { kind: 'none', summary: '' }),
      checks: J.parse(r.checks as string, []),
      unresolved: J.parse(r.unresolved as string, []),
      evidence: (r.evidence as string | null) ?? null,
      createdBy: r.created_by as string,
      createdAt: r.created_at as string,
    }
  }

  listVerifications(taskId: string): VerificationRecord[] {
    return (
      this.db.prepare(`SELECT * FROM verifications WHERE task_id = ? ORDER BY created_at ASC`).all(taskId) as Record<string, unknown>[]
    ).map((r) => ({
      id: r.id as string,
      taskId: r.task_id as string,
      deliveryId: (r.delivery_id as string | null) ?? null,
      verdict: r.verdict as 'pass' | 'fail',
      criteria: J.parse(r.criteria as string, []),
      subject: J.parse(r.subject as string | null, null),
      evidence: (r.evidence as string | null) ?? null,
      createdBy: r.created_by as string,
      createdAt: r.created_at as string,
    }))
  }

  /** Record presentation to the recipient; auto-closes unless the task requires ack. */
  recordPresentation(taskId: string, actor: string, note?: string): Task | null {
    const task = this.getTask(taskId)
    if (!task || task.state !== 'verified') return null
    this.db.transaction(() => {
      this.setState(taskId, 'presented', actor, 'verified', { note: note ?? null })
      this.event(taskId, EVENT.PRESENTATION_RECORDED, actor, { recipient: task.owner, note: note ?? null })
      if (!task.requiresAck) this.setState(taskId, 'done', actor, 'presented', { autoAck: true })
    }).immediate()
    return this.getTask(taskId)!
  }

  acknowledgeTask(taskId: string, actor: string): Task | null {
    return this.transition(taskId, ['presented'], 'done', actor, { data: { ackBy: actor } })
  }

  // -- telemetry ---------------------------------------------------------------

  listRuns(opts: { taskId?: string; limit?: number } = {}): RunRecord[] {
    const params: unknown[] = []
    let sql = `SELECT * FROM runs`
    if (opts.taskId) {
      sql += ` WHERE task_id = ?`
      params.push(opts.taskId)
    }
    sql += ` ORDER BY created_at DESC, rowid DESC LIMIT ?`
    // clamp below 1 too: SQLite treats a negative LIMIT as unlimited
    params.push(Math.min(Math.max(opts.limit ?? 100, 1), 1000))
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToRun)
  }

  roleStats(opts: { since?: string } = {}): RoleStats[] {
    const params: unknown[] = []
    let where = ''
    if (opts.since) {
      where = `WHERE created_at >= ?`
      params.push(opts.since)
    }
    // A failed execute outcome lands as 'failed' (final) or 'retry' (requeued):
    // both count as failed runs. Likewise a fail verdict lands as 'failed' or 'rework'.
    const rows = this.db
      .prepare(
        `SELECT role, role_version,
           COUNT(*) AS runs,
           COALESCE(SUM(step = 'execute'), 0) AS execute_runs,
           COALESCE(SUM(step = 'verify'), 0) AS verify_runs,
           COALESCE(SUM(step = 'execute' AND transition = 'delivered'), 0) AS delivered,
           COALESCE(SUM(step = 'execute' AND transition IN ('failed','retry')), 0) AS failed,
           COALESCE(SUM(step = 'execute' AND transition = 'blocked'), 0) AS blocked,
           COALESCE(SUM(step = 'execute' AND transition = 'scope_mismatch'), 0) AS scope_mismatch,
           COALESCE(SUM(step = 'execute' AND transition = 'awaiting_approval'), 0) AS awaiting_approval,
           COALESCE(SUM(transition = 'planned'), 0) AS planned,
           COALESCE(SUM(step = 'verify' AND transition = 'verified'), 0) AS verify_pass,
           COALESCE(SUM(step = 'verify' AND transition IN ('rework','failed')), 0) AS verify_fail,
           COALESCE(SUM(outcome_status IN ('stale','released','expired')), 0) AS stale_or_released,
           COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
           COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
           COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
           AVG(duration_ms) AS avg_duration_ms
         FROM runs ${where}
         GROUP BY role, role_version
         ORDER BY total_cost_usd DESC, role ASC, role_version ASC`
      )
      .all(...params) as Record<string, unknown>[]
    return rows.map((r) => {
      const delivered = r.delivered as number
      const totalCostUsd = r.total_cost_usd as number
      return {
        role: r.role as string,
        roleVersion: (r.role_version as string | null) ?? null,
        runs: r.runs as number,
        executeRuns: r.execute_runs as number,
        verifyRuns: r.verify_runs as number,
        delivered,
        failed: r.failed as number,
        blocked: r.blocked as number,
        scopeMismatch: r.scope_mismatch as number,
        awaitingApproval: r.awaiting_approval as number,
        planned: r.planned as number,
        verifyPass: r.verify_pass as number,
        verifyFail: r.verify_fail as number,
        staleOrReleased: r.stale_or_released as number,
        totalCostUsd,
        totalInputTokens: r.total_input_tokens as number,
        totalOutputTokens: r.total_output_tokens as number,
        avgDurationMs: (r.avg_duration_ms as number | null) ?? null,
        costPerDelivered: delivered > 0 ? totalCostUsd / delivered : null,
      }
    })
  }

  taskCost(taskId: string, opts: { since?: string } = {}): TaskCost | undefined {
    if (!this.getTask(taskId)) return undefined
    const AGG = `COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost_usd,
      COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens`
    // opts.since filters the run aggregates (self and subtree alike); the
    // subtree task count stays unfiltered — it counts tasks, not runs.
    const sinceSql = opts.since ? ` AND created_at >= ?` : ''
    const sinceParams: string[] = opts.since ? [opts.since] : []
    const self = this.db
      .prepare(`SELECT ${AGG} FROM runs WHERE task_id = ?${sinceSql}`)
      .get(taskId, ...sinceParams) as Record<string, number>
    // UNION (not ALL) so a parent_id cycle cannot recurse forever
    const SUBTREE = `WITH RECURSIVE sub(id) AS (
      VALUES(?) UNION SELECT t.id FROM tasks t JOIN sub ON t.parent_id = sub.id)`
    const tasks = (this.db.prepare(`${SUBTREE} SELECT COUNT(*) AS n FROM sub`).get(taskId) as { n: number }).n
    const sr = this.db
      .prepare(`${SUBTREE} SELECT ${AGG} FROM runs WHERE task_id IN (SELECT id FROM sub)${sinceSql}`)
      .get(taskId, ...sinceParams) as Record<string, number>
    return {
      taskId,
      runs: self.runs!,
      costUsd: self.cost_usd!,
      inputTokens: self.input_tokens!,
      outputTokens: self.output_tokens!,
      subtree: {
        tasks,
        runs: sr.runs!,
        costUsd: sr.cost_usd!,
        inputTokens: sr.input_tokens!,
        outputTokens: sr.output_tokens!,
      },
    }
  }

  // -- purge -------------------------------------------------------------------

  /**
   * Delete terminal task records older than `before` (optionally one
   * project's), with every row attached to them. Eligibility is purge.ts's
   * shared computation; a real purge also advances each affected project's
   * `purgedBefore:<id>` watermark.
   */
  purge(opts: { before: string; states?: TaskState[]; dryRun?: boolean; project?: string; includePublished?: boolean }, actor = 'system'): PurgeResult {
    const states = opts.states ?? [...PURGE_DEFAULT_STATES]
    validatePurgeStates(states)
    const dryRun = opts.dryRun ?? false
    return this.db.transaction((): PurgeResult => {
      const { taskIds, skipped } = purgeEligibility(this.db, { before: opts.before, states, project: opts.project, includePublished: opts.includePublished })
      const projectsHit = dryRun ? [] : this.projectsOf(taskIds)
      const tables: { name: string; col: string }[] = [
        { name: 'tasks', col: 'id' },
        { name: 'task_revisions', col: 'task_id' },
        { name: 'claims', col: 'task_id' },
        { name: 'events', col: 'task_id' },
        { name: 'deliveries', col: 'task_id' },
        { name: 'verifications', col: 'task_id' },
        { name: 'checkpoints', col: 'task_id' },
        { name: 'runs', col: 'task_id' },
        { name: 'decisions', col: 'task_id' },
        { name: 'external_actions', col: 'task_id' },
      ]
      // Chunked so a large purge never expands past SQLite's bound-variable
      // cap; every batch runs inside this same transaction, so counts and
      // atomicity are unchanged.
      const counts: Record<string, number> = {}
      const batches = chunk(taskIds, PURGE_CHUNK_SIZE)
      for (const t of tables) {
        let n = 0
        for (const batch of batches) {
          const idPh = batch.map(() => '?').join(',')
          if (dryRun) {
            n += (
              this.db.prepare(`SELECT COUNT(*) AS n FROM ${t.name} WHERE ${t.col} IN (${idPh})`).get(...batch) as {
                n: number
              }
            ).n
          } else {
            n += this.db.prepare(`DELETE FROM ${t.name} WHERE ${t.col} IN (${idPh})`).run(...batch).changes
          }
        }
        counts[t.name] = n
      }
      // a purge that deleted nothing leaves no event: nothing was cleaned up
      if (!dryRun && taskIds.length > 0) {
        this.event(null, EVENT.PURGE, actor, {
          tasks: taskIds.length,
          cutoff: opts.before,
          states: [...states],
          counts,
          // the projects it deleted from (their watermarks advance below)
          projects: projectsHit,
          ...(opts.project !== undefined ? { project: opts.project } : {}),
        })
        for (const p of projectsHit) {
          const key = purgedBeforeKey(p)
          const cur = this.projects.getSetting(key)
          if (!cur || cur < opts.before) this.projects.setSetting(key, opts.before, actor)
        }
      }
      return { dryRun, cutoff: opts.before, states: [...states], taskIds, counts, skipped, project: opts.project ?? null }
    }).immediate()
  }

  /** Distinct projects of the given task ids. */
  private projectsOf(taskIds: string[]): string[] {
    const out = new Set<string>()
    for (const batch of chunk(taskIds, PURGE_CHUNK_SIZE)) {
      const rows = this.db
        .prepare(`SELECT DISTINCT project FROM tasks WHERE id IN (${batch.map(() => '?').join(',')})`)
        .all(...batch) as { project: string }[]
      for (const r of rows) out.add(r.project)
    }
    return [...out].sort()
  }

  // -- decisions ---------------------------------------------------------------

  createDecision(input: {
    taskId?: string | null
    kind?: 'external_action' | 'decision'
    title: string
    description?: string
    payload?: unknown
    requestedBy: string
  }): Decision {
    const id = newId('dec')
    const payload = input.payload ?? null
    this.db
      .prepare(
        `INSERT INTO decisions(id, task_id, kind, title, description, payload, payload_hash, requested_by, status, created_at)
         VALUES(?,?,?,?,?,?,?,?, 'pending', ?)`
      )
      .run(id, input.taskId ?? null, input.kind ?? 'decision', input.title, input.description ?? '', J.str(payload), payloadHash(payload), input.requestedBy, nowIso())
    this.event(input.taskId ?? null, EVENT.DECISION_REQUESTED, input.requestedBy, { decisionId: id, title: input.title })
    return this.getDecision(id)!
  }

  getDecision(id: string): Decision | undefined {
    const r = this.db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(id) as Record<string, unknown> | undefined
    return r ? rowToDecision(r) : undefined
  }

  listDecisions(filter: { status?: Decision['status']; taskId?: string; limit?: number } = {}): Decision[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.status) {
      where.push('status = ?')
      params.push(filter.status)
    }
    if (filter.taskId) {
      where.push('task_id = ?')
      params.push(filter.taskId)
    }
    const sql = `SELECT * FROM decisions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`
    // clamp below 1 too: SQLite treats a negative LIMIT as unlimited
    params.push(Math.min(Math.max(filter.limit ?? 200, 1), 1000))
    return (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToDecision)
  }

  /** Record a human decision. Approving resumes an awaiting task to `ready`. */
  resolveDecision(id: string, status: 'approved' | 'denied', decidedBy: string, note?: string): Decision | null {
    let out: Decision | null = null
    this.db.transaction(() => {
      const res = this.db
        .prepare(`UPDATE decisions SET status = ?, decided_by = ?, decided_at = ?, note = ? WHERE id = ? AND status = 'pending'`)
        .run(status, decidedBy, nowIso(), note ?? null, id)
      if (res.changes === 0) return
      const decision = this.getDecision(id)!
      this.event(decision.taskId, EVENT.DECISION_RESOLVED, decidedBy, { decisionId: id, status, note: note ?? null })
      if (decision.taskId) {
        const task = this.getTask(decision.taskId)
        if (task && task.state === 'awaiting_approval') {
          if (status === 'approved') {
            // A role-less task was held by the planner: resume it to planning,
            // not 'ready', where no worker role could ever claim it.
            const resume: TaskState = task.role ? 'ready' : 'planning'
            this.setState(task.id, resume, decidedBy, 'awaiting_approval', { decisionId: id })
          } else {
            this.setState(task.id, 'blocked', decidedBy, 'awaiting_approval', { decisionId: id }, { blockedReason: `denied: ${note ?? decision.title}` })
          }
        }
      }
      out = decision
    }).immediate()
    return out ? this.getDecision(id)! : null
  }

  // -- workers -------------------------------------------------------------

  /**
   * Register (or refresh) a worker. `projects` — the projects this worker
   * serves — is persisted in workers.meta and bounds the worker's claims
   * (claimNext's project-membership guard, authority.md §3.3). Registering
   * WITHOUT projects keeps the worker unrestricted for backward compatibility
   * (existing callers, tests, trusted CLI code) — but the HARNESS always
   * passes its project(s), so a real worker is always bounded.
   */
  upsertWorker(info: {
    id: string
    name: string
    roles: string[]
    runner: string
    projects?: string[]
    meta?: Record<string, unknown>
  }): void {
    const now = nowIso()
    const meta: Record<string, unknown> = {
      ...(info.meta ?? {}),
      ...(info.projects && info.projects.length > 0 ? { projects: info.projects } : {}),
    }
    this.db
      .prepare(
        `INSERT INTO workers(id, name, roles, runner, status, started_at, heartbeat_at, meta)
         VALUES(?,?,?,?,'online',?,?,?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, roles = excluded.roles, runner = excluded.runner,
           status = 'online', heartbeat_at = excluded.heartbeat_at, meta = excluded.meta`
      )
      .run(info.id, info.name, J.str(info.roles), info.runner, now, now, J.str(meta))
    this.event(null, EVENT.WORKER_ONLINE, info.id, {
      name: info.name,
      roles: info.roles,
      runner: info.runner,
      ...(info.projects && info.projects.length > 0 ? { projects: info.projects } : {}),
    })
  }

  heartbeatWorker(id: string): void {
    this.db.prepare(`UPDATE workers SET heartbeat_at = ?, status = 'online' WHERE id = ?`).run(nowIso(), id)
  }

  markWorkerOffline(id: string, actor = 'orchestrator'): void {
    const res = this.db.prepare(`UPDATE workers SET status = 'offline' WHERE id = ? AND status = 'online'`).run(id)
    if (res.changes > 0) this.event(null, EVENT.WORKER_OFFLINE, actor, { workerId: id })
  }

  listWorkers(): WorkerInfo[] {
    return (this.db.prepare(`SELECT * FROM workers ORDER BY started_at ASC`).all() as Record<string, unknown>[]).map((r) => ({
      id: r.id as string,
      name: r.name as string,
      roles: J.parse(r.roles as string, []),
      runner: r.runner as string,
      status: r.status as 'online' | 'offline',
      startedAt: r.started_at as string,
      heartbeatAt: r.heartbeat_at as string,
      meta: J.parse(r.meta as string, {}),
    }))
  }

  // -- external actions (transactional outbox) --------------------------------

  enqueueExternalAction(input: {
    kind: string
    payload: unknown
    idempotencyKey: string
    taskId?: string
    decisionId?: string
  }): ExternalAction | null {
    const now = nowIso()
    this.db.transaction(() => {
      try {
        this.db
          .prepare(
            `INSERT INTO external_actions(id, task_id, idempotency_key, kind, payload, status, decision_id, created_at, updated_at)
             VALUES(?,?,?,?,?,'pending',?,?,?)`
          )
          .run(newId('x'), input.taskId ?? null, input.idempotencyKey, input.kind, J.str(input.payload), input.decisionId ?? null, now, now)
      } catch (err) {
        if (err instanceof Error && /UNIQUE/.test(err.message)) {
          return // already enqueued: idempotent
        }
        throw err
      }
      this.event(input.taskId ?? null, EVENT.ACTION_ENQUEUED, 'system', { kind: input.kind, idempotencyKey: input.idempotencyKey })
    }).immediate()
    return this.getExternalActionByKey(input.idempotencyKey)
  }

  getExternalActionByKey(key: string): ExternalAction | null {
    const r = this.db.prepare(`SELECT * FROM external_actions WHERE idempotency_key = ?`).get(key) as
      | Record<string, unknown>
      | undefined
    return r ? this.rowToAction(r) : null
  }

  /** Claim the next pending action for delivery; marks it in_flight. */
  claimNextExternalAction(kinds?: string[]): ExternalAction | null {
    return this.db.transaction((): ExternalAction | null => {
      let sql = `SELECT * FROM external_actions WHERE status = 'pending'`
      const params: unknown[] = []
      if (kinds && kinds.length > 0) {
        sql += ` AND kind IN (${kinds.map(() => '?').join(',')})`
        params.push(...kinds)
      }
      sql += ` ORDER BY created_at ASC LIMIT 1`
      const r = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined
      if (!r) return null
      const now = nowIso()
      // compare-and-set: only a still-pending action is claimed, so two processes never both run it
      const moved = this.db.prepare(`UPDATE external_actions SET status = 'in_flight', updated_at = ? WHERE id = ? AND status = 'pending'`).run(now, r.id)
      if (moved.changes === 0) return null
      return this.rowToAction({ ...r, status: 'in_flight', updated_at: now })
    }).immediate()
  }

  /**
   * Take over an action for reconciliation (compare-and-set): an `unknown`
   * one, or an `in_flight` one whose process is presumed dead, exactly as it
   * was read (same status and updated_at). Refreshes it to in_flight under
   * this process; null when another process got there first or it moved on.
   */
  reclaimExternalAction(action: Pick<ExternalAction, 'id' | 'status' | 'updatedAt'>): ExternalAction | null {
    if (action.status !== 'in_flight' && action.status !== 'unknown') return null
    const now = nowIso()
    const moved = this.db
      .prepare(`UPDATE external_actions SET status = 'in_flight', updated_at = ? WHERE id = ? AND status = ? AND updated_at = ?`)
      .run(now, action.id, action.status, action.updatedAt)
    if (moved.changes === 0) return null
    const r = this.db.prepare(`SELECT * FROM external_actions WHERE id = ?`).get(action.id) as Record<string, unknown>
    return this.rowToAction(r)
  }

  /**
   * Record an action's outcome. Only an action still in flight (or in
   * doubt, `unknown`) is resolved: a late or duplicate resolution never
   * overwrites a recorded outcome (a `failed` can never replace a
   * `succeeded`). Returns false, writing nothing, when the action was not
   * open.
   */
  resolveExternalAction(id: string, status: 'succeeded' | 'failed' | 'unknown', result?: unknown): boolean {
    const moved = this.db
      .prepare(`UPDATE external_actions SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status IN ('in_flight','unknown')`)
      .run(status, J.str(result ?? null), nowIso(), id)
    if (moved.changes === 0) return false
    const r = this.db.prepare(`SELECT task_id, kind FROM external_actions WHERE id = ?`).get(id) as
      | { task_id: string | null; kind: string }
      | undefined
    this.event(r?.task_id ?? null, EVENT.ACTION_RESOLVED, 'system', { actionId: id, status, kind: r?.kind })
    return true
  }

  /** Actions needing reconciliation after a crash: in_flight or unknown. */
  listUnreconciledActions(): ExternalAction[] {
    return (
      this.db.prepare(`SELECT * FROM external_actions WHERE status IN ('in_flight','unknown') ORDER BY created_at ASC`).all() as Record<string, unknown>[]
    ).map((r) => this.rowToAction(r))
  }

  private rowToAction(r: Record<string, unknown>): ExternalAction {
    return {
      id: r.id as string,
      taskId: (r.task_id as string | null) ?? null,
      idempotencyKey: r.idempotency_key as string,
      kind: r.kind as string,
      payload: J.parse(r.payload as string, null),
      status: r.status as ExternalAction['status'],
      result: J.parse(r.result as string | null, null),
      decisionId: (r.decision_id as string | null) ?? null,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    }
  }

  // -- role pins -------------------------------------------------------------

  pinRole(name: string, version: string, approvedBy: string): void {
    this.db
      .prepare(
        `INSERT INTO role_pins(name, version, approved_by, approved_at) VALUES(?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET version = excluded.version, approved_by = excluded.approved_by, approved_at = excluded.approved_at`
      )
      .run(name, version, approvedBy, nowIso())
  }

  getRolePin(name: string): { name: string; version: string; approvedBy: string | null; approvedAt: string | null } | null {
    const r = this.db.prepare(`SELECT * FROM role_pins WHERE name = ?`).get(name) as Record<string, unknown> | undefined
    return r
      ? {
          name: r.name as string,
          version: r.version as string,
          approvedBy: (r.approved_by as string | null) ?? null,
          approvedAt: (r.approved_at as string | null) ?? null,
        }
      : null
  }

  listRolePins(): { name: string; version: string }[] {
    return this.db.prepare(`SELECT name, version FROM role_pins ORDER BY name`).all() as { name: string; version: string }[]
  }
}

const TASK_LIVE_STATES: TaskState[] = [
  'intake',
  'tasked',
  'planning',
  'ready',
  'executing',
  'delivered',
  'verifying',
  'verified',
  'presented',
  'blocked',
  'awaiting_approval',
]
