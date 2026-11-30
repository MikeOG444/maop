import { z } from 'zod'
import type { ClaimCandidate } from './eligibility.ts'
import { CriterionInputSchema, type Criterion } from './handoff.ts'

// ---------------------------------------------------------------------------
// Task lifecycle
// ---------------------------------------------------------------------------

export const TASK_STATES = [
  'intake', // missing outcome/owner/criteria — not yet dispatchable
  'tasked', // complete spec, awaiting routing
  'planning', // routed to the planner role for decomposition / role selection
  'ready', // dispatchable: role valid, deps met
  'executing', // a worker holds an active execute claim
  'delivered', // artifact + checks recorded; awaiting verification
  'verifying', // a worker holds an active verify claim
  'verified', // criterion-level verification passed
  'presented', // delivered to the recipient; awaiting ack if required
  'done', // closed
  'blocked', // needs something; blocker records what and who can unblock
  'awaiting_approval', // paused on a human decision
  'failed', // terminal, with recorded reason
  'canceled', // terminal
  'superseded', // terminal, replaced by another task
] as const
export type TaskState = (typeof TASK_STATES)[number]
export const TaskStateSchema = z.enum(TASK_STATES)

export const TERMINAL_STATES: readonly TaskState[] = ['done', 'failed', 'canceled', 'superseded']
/** Dep is satisfied when the dep task reached one of these. */
export const DEP_SATISFIED_STATES: readonly TaskState[] = ['verified', 'presented', 'done']

export const STEPS = ['execute', 'verify', 'present'] as const
export type Step = (typeof STEPS)[number]
export const StepSchema = z.enum(STEPS)

/** The role name that planning work is routed to. */
export const PLANNER_ROLE = 'planner'

// ---------------------------------------------------------------------------
// Task spec
// ---------------------------------------------------------------------------

export const TaskScopeSchema = z
  .object({
    repo: z.string().optional(),
    branch: z.string().optional(),
    paths: z.array(z.string()).optional(),
    constraints: z.array(z.string()).optional(),
    workspace: z.string().optional(),
    notes: z.string().optional(),
  })
  .passthrough()
export type TaskScope = z.infer<typeof TaskScopeSchema>

export const TaskSpecInputSchema = z.object({
  project: z.string().min(1).default('default'),
  parentId: z.string().optional(),
  title: z.string().min(1),
  /** Desired outcome — what done means, in prose. */
  outcome: z.string().default(''),
  /** Accountable owner, e.g. "human:mike" or "agent:planner-1". */
  owner: z.string().default(''),
  /** Role from the catalog. Omit to route through planning. */
  role: z.string().optional(),
  /** Role that verifies this task's deliveries. */
  verifyRole: z.string().default('verifier'),
  /** Observable acceptance criteria; the store gives each a stable id (handoff.ts). */
  acceptanceCriteria: z.array(CriterionInputSchema).default([]),
  /** The expected deliverable, in prose: required before execution (handoff.ts). */
  deliverable: z.string().default(''),
  scope: TaskScopeSchema.default({}),
  /** Task ids this task depends on. */
  deps: z.array(z.string()).default([]),
  /** Source references: URLs, file paths, prior task ids. */
  context: z.array(z.string()).default([]),
  priority: z.number().int().default(0),
  maxAttempts: z.number().int().min(1).default(3),
  /** When true the task stays `presented` until the recipient acknowledges. */
  requiresAck: z.boolean().default(false),
})
export type TaskSpecInput = z.input<typeof TaskSpecInputSchema>
export type TaskSpec = z.output<typeof TaskSpecInputSchema>

/** Where a planned task sits in its work tree (null for roots and pre-v4 rows). */
export interface TaskLineage {
  /** The intake task the tree grew from. */
  rootId: string
  /** The root's revision (the source PRD revision) when this task was planned. */
  rootRevision: number
  /** 0 for the root, 1 for its children, … */
  depth: number
  /** The source requirements this task serves, as the planner named them. */
  requirements: string[]
}

/** One planning decision, durable (Store.listPlans). */
export interface PlanRecord {
  id: string
  taskId: string
  revision: number
  attempt: number
  size: 'single' | 'flat' | 'oversized' | 'unstated'
  rationale: string
  /** applied: the tree changed; replayed: identical to an applied plan, nothing changed; stopped: a limit or rule stopped it. */
  status: 'applied' | 'replayed' | 'stopped'
  planHash: string
  children: { key: string; taskId: string; reused: boolean }[]
  stopReason: string | null
  createdBy: string
  createdAt: string
}

export interface Task extends Omit<TaskSpec, 'acceptanceCriteria'> {
  acceptanceCriteria: Criterion[]
  lineage: TaskLineage | null
  /** The plan-local key this task was created under (unique per parent). */
  planKey: string | null
  /** How a planned parent closes: assembled by MAOP or combined by a role. */
  closing: 'assemble' | 'combine' | null
  id: string
  revision: number
  state: TaskState
  attempts: number
  /** Verify claims created against the current delivery (reset on each new delivery). */
  verifyAttempts: number
  /** ISO time before which the task must not be dispatched (retry backoff). */
  runAfter: string | null
  blockedReason: string | null
  supersededBy: string | null
  createdAt: string
  updatedAt: string
}

// ---------------------------------------------------------------------------
// Artifacts, checks, verification
// ---------------------------------------------------------------------------

/**
 * A link from a parent's delivery to the exact verified version of one of its
 * planned children. Written by the store only; agent-supplied links are dropped.
 */
export const ArtifactLinkSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  /** The delivery the child's latest passing verification checked. */
  deliveryId: z.string(),
  verificationId: z.string(),
  revision: z.number().int(),
  attempt: z.number().int(),
  summary: z.string(),
  /** API path that resolves to exactly this delivery: /api/deliveries/<deliveryId>. */
  href: z.string(),
})
export type ArtifactLink = z.infer<typeof ArtifactLinkSchema>

export const ArtifactRefSchema = z.object({
  kind: z.enum(['git', 'files', 'text', 'none']),
  repo: z.string().optional(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  paths: z.array(z.string()).optional(),
  /** What was produced, in prose. Always present so the record reads on its own. */
  summary: z.string(),
  /** Inline content for kind=text. */
  content: z.string().optional(),
  /** Parent tasks only: the verified versions of the planned children this delivery rolls up. */
  links: z.array(ArtifactLinkSchema).optional(),
  /** Code in a registered project: the base the work started from (filled by the harness / integrator). */
  base: z.object({ branch: z.string().nullable().optional(), commit: z.string() }).optional(),
})
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>

export const CheckResultSchema = z.object({
  name: z.string(),
  status: z.enum(['pass', 'fail', 'skipped']),
  detail: z.string().optional(),
})
export type CheckResult = z.infer<typeof CheckResultSchema>

export const CriterionResultSchema = z.object({
  /** The recorded criterion's id (handoff.ts). Results without one are matched by exact text. */
  id: z.string().optional(),
  criterion: z.string().default(''),
  status: z.enum(['pass', 'fail', 'unchecked']),
  evidence: z.string().optional(),
})
export type CriterionResult = z.infer<typeof CriterionResultSchema>

export const VerificationSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  criteria: z.array(CriterionResultSchema).default([]),
  evidence: z.string().optional(),
})
export type Verification = z.infer<typeof VerificationSchema>

// ---------------------------------------------------------------------------
// Worker outcome (the harness contract's structured status)
// ---------------------------------------------------------------------------

export const BlockerSchema = z.object({
  reason: z.string(),
  /** What is needed to unblock. */
  needs: z.string().optional(),
  /** Who can unblock it, e.g. "human:mike" or a role name. */
  ownerHint: z.string().optional(),
  revisitAt: z.string().optional(),
})
export type Blocker = z.infer<typeof BlockerSchema>

export const ApprovalRequestSchema = z.object({
  title: z.string(),
  description: z.string(),
  kind: z.enum(['external_action', 'decision']).default('decision'),
  /** The specific action/version being approved. Hashing this detects material change. */
  payload: z.unknown().optional(),
})
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>

/**
 * A child spec inside a plan. Task ids do not exist until the store applies the
 * plan, so siblings refer to each other by plan-local keys.
 */
export const PlanChildSchema = TaskSpecInputSchema.extend({
  /** task: executable now, names its role. brief: needs its own planning pass. Default: task when a role is set. */
  kind: z.enum(['task', 'brief']).optional(),
  /**
   * No default here: a child that names no project inherits its parent's when
   * the store applies the plan. TaskSpecInputSchema's 'default' would
   * otherwise strand the children of a named project where its pool never looks.
   */
  project: z.string().min(1).optional(),
  /** Plan-local name other children can depend on. */
  key: z.string().min(1).optional(),
  /** Keys of siblings that must be verified before this child may execute. */
  dependsOn: z.array(z.string()).default([]),
  /** The source requirements this child serves (PRD section names or criterion ids). */
  requirements: z.array(z.string()).default([]),
})
export type PlanChild = z.output<typeof PlanChildSchema>

/** A child's identity within its parent's plan: its key, or (legacy plans) its title. */
export function planChildKey(child: { key?: string; title: string }): string {
  return child.key ?? child.title
}

/** A child is a brief (planned again) unless it is an executable task with a role. */
export function childKind(child: { kind?: 'task' | 'brief'; role?: string }): 'task' | 'brief' {
  return child.kind ?? (child.role ? 'task' : 'brief')
}

/**
 * Child indices in an order where every child follows the siblings it depends
 * on. `dependsOn` may also name `existingKeys`: siblings created by an
 * earlier plan of the same parent. Throws on duplicate keys, unknown keys and
 * cycles.
 */
export function orderPlanChildren(
  children: readonly { key?: string; title: string; dependsOn: readonly string[] }[],
  existingKeys: ReadonlySet<string> = new Set()
): number[] {
  const byKey = new Map<string, number>()
  children.forEach((c, i) => {
    const k = planChildKey(c)
    if (byKey.has(k)) throw new Error(`plan has duplicate key "${k}"`)
    byKey.set(k, i)
  })
  const order: number[] = []
  const state = new Map<number, 'visiting' | 'done'>()
  const visit = (i: number): void => {
    if (state.get(i) === 'done') return
    if (state.get(i) === 'visiting') throw new Error(`plan dependsOn has a cycle through "${planChildKey(children[i]!)}"`)
    state.set(i, 'visiting')
    for (const key of children[i]!.dependsOn) {
      const dep = byKey.get(key)
      if (dep === undefined) {
        if (existingKeys.has(key)) continue
        throw new Error(`plan dependsOn names unknown key "${key}"`)
      }
      visit(dep)
    }
    state.set(i, 'done')
    order.push(i)
  }
  children.forEach((_, i) => visit(i))
  return order
}

/** The planner's size decision, recorded with its reason (oversized-PRD PRD, "How MAOP determines size"). */
export const PlanAssessmentSchema = z.object({
  size: z.enum(['single', 'flat', 'oversized']),
  rationale: z.string().min(1),
})
export type PlanAssessment = z.infer<typeof PlanAssessmentSchema>

/** How a planned parent closes once its children are verified. */
export const ParentClosingSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('assemble') }),
  z.object({ mode: z.literal('combine'), role: z.string().min(1) }),
])
export type ParentClosing = z.infer<typeof ParentClosingSchema>

/** Planner output: decomposition applied by the store when a planning task delivers. */
export const PlanOutputSchema = z
  .object({
    /** Why the planner chose a single task, a flat plan, or child briefs. Required by the current planner contract. */
    assessment: PlanAssessmentSchema.optional(),
    /** Child tasks and briefs to create; the parent becomes dependent on all of them. */
    children: z.array(PlanChildSchema).default([]),
    /** single: the role that executes this task directly. Legacy plans: the role that closes the parent (combine). */
    role: z.string().optional(),
    /** How the parent closes after its children are verified. */
    parent: ParentClosingSchema.optional(),
    /** single or combine: the expected deliverable of THIS task, when it has none yet. */
    deliverable: z.string().optional(),
    notes: z.string().optional(),
  })
  .superRefine((plan, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message })
    try {
      orderPlanChildren(plan.children)
    } catch (err) {
      issue((err as Error).message)
    }
    const size = plan.assessment?.size
    if (size === 'single') {
      if (!plan.role) issue('single: set role to the catalog role that executes this task as-is')
      if (plan.children.length) issue('single: no children; a single task is routed straight to its role')
    }
    if (plan.children.length) {
      if (!plan.parent && !plan.role) issue('parent: say how the parent closes ({ "mode": "assemble" } or { "mode": "combine", "role": "<role>" })')
      if (size === 'flat') {
        for (const c of plan.children) if (childKind(c) === 'brief') issue(`flat: "${planChildKey(c)}" is a brief; a flat plan specifies executable tasks only`)
      }
      if (size === 'oversized' && !plan.children.some((c) => childKind(c) === 'brief')) {
        issue('oversized: no child is a brief; an oversized plan sends at least one outcome to its own planning pass')
      }
    }
    for (const c of plan.children) {
      const k = planChildKey(c)
      if (plan.assessment && !c.key) issue(`"${c.title}" needs an explicit key: new plans identify every child by a stable key`)
      if (childKind(c) === 'task' && !c.role) issue(`"${k}": a task needs a role`)
      if (c.kind === 'brief' && c.role) issue(`"${k}": a brief has no role; it gets its own planning pass (use "kind": "task" to execute it directly)`)
      if (!c.outcome.trim()) issue(`"${k}": needs an outcome`)
      if (c.acceptanceCriteria.length === 0) issue(`"${k}": needs at least one acceptance criterion`)
      if (c.acceptanceCriteria.some((a) => (typeof a === 'string' ? a : 'text' in a ? a.text : 'x').trim() === '')) {
        issue(`"${k}": an acceptance criterion is blank; every criterion must be observable`)
      }
    }
  })
export type PlanOutput = z.infer<typeof PlanOutputSchema>

/** How the parent of `plan` closes: parent.mode, else (legacy) combine with `role`; null for a single task. */
export function resolvedClosing(plan: PlanOutput): ParentClosing | null {
  if (plan.children.length === 0) return null
  if (plan.parent) return plan.parent
  return plan.role ? { mode: 'combine', role: plan.role } : null
}

export const UsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  costUsd: z.number().optional(),
  numTurns: z.number().optional(),
  /** Runner session id (Agent SDK session, herder session, …) for resume/audit. */
  sessionId: z.string().optional(),
  /** Model that actually ran (may differ from the role's configured alias). */
  model: z.string().optional(),
  /** Runner kind that executed the agent, e.g. "sdk" or "mock". */
  runner: z.string().optional(),
})
export type Usage = z.infer<typeof UsageSchema>

export const OUTCOME_STATUSES = [
  'delivered',
  'blocked',
  'awaiting_approval',
  'scope_mismatch',
  'failed',
] as const
export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number]

export const WorkerOutcomeSchema = z.object({
  status: z.enum(OUTCOME_STATUSES),
  artifact: ArtifactRefSchema.optional(),
  checks: z.array(CheckResultSchema).default([]),
  unresolved: z.array(z.string()).default([]),
  evidence: z.string().optional(),
  /** Required for verify-step outcomes with status=delivered. */
  verification: VerificationSchema.optional(),
  blocker: BlockerSchema.optional(),
  approval: ApprovalRequestSchema.optional(),
  plan: PlanOutputSchema.optional(),
  checkpoint: z.unknown().optional(),
  notes: z.string().optional(),
  usage: UsageSchema.optional(),
})
export type WorkerOutcome = z.input<typeof WorkerOutcomeSchema>
export type ParsedWorkerOutcome = z.output<typeof WorkerOutcomeSchema>

// ---------------------------------------------------------------------------
// Roles (catalog)
// ---------------------------------------------------------------------------

export const SkillRefSchema = z.object({
  name: z.string(),
  /** Git repo URL the skill lives in. */
  source: z.string(),
  /** Path of the skill directory inside the repo. */
  path: z.string().optional(),
  /** Pinned commit SHA. Unpinned skills are flagged by `maop catalog audit`. */
  pin: z.string().optional(),
  trust: z.enum(['official', 'community', 'local']).default('community'),
  note: z.string().optional(),
})
export type SkillRef = z.infer<typeof SkillRefSchema>

export const McpRefSchema = z.object({
  name: z.string(),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().optional(),
  note: z.string().optional(),
})
export type McpRef = z.infer<typeof McpRefSchema>

export const RoleConfigSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  /** What this role owns / contributes to / hands off (principle 5). */
  owns: z.array(z.string()).default([]),
  contributes: z.array(z.string()).default([]),
  handsOff: z.array(z.string()).default([]),
  /** Model alias or full model name passed to the runner. */
  model: z.string().optional(),
  maxTurns: z.number().int().default(60),
  timeoutMinutes: z.number().default(30),
  maxBudgetUsd: z.number().optional(),
  permissionMode: z.string().default('acceptEdits'),
  /** Role that verifies tasks executed by this role. */
  verifyRole: z.string().default('verifier'),
  tools: z
    .object({
      allowed: z.array(z.string()).default([]),
      disallowed: z.array(z.string()).default([]),
    })
    .default({}),
  skills: z.array(SkillRefSchema).default([]),
  mcp: z.array(McpRefSchema).default([]),
  /** Markdown instructions (loaded from instructions.md next to role.yaml). */
  instructions: z.string().default(''),
})
export type RoleConfigInput = z.input<typeof RoleConfigSchema>
export type RoleConfig = z.output<typeof RoleConfigSchema>

/** A role at an exact content-hash version, as recorded in assignments. */
export interface PinnedRole {
  config: RoleConfig
  /** sha256 of the role directory contents. */
  version: string
  dir: string
}

// ---------------------------------------------------------------------------
// Claims & assignments (harness contract input)
// ---------------------------------------------------------------------------

export interface Claim {
  id: string
  taskId: string
  revision: number
  step: Step
  attempt: number
  agentId: string
  role: string
  roleVersion: string | null
  token: string
  status: 'active' | 'completed' | 'released' | 'expired'
  sessionId: string | null
  claimedAt: string
  expiresAt: string
  heartbeatAt: string
}

export interface Assignment {
  claim: Claim
  task: Task
  checkpoint: unknown | null
  /** Approved decisions attached to this task (e.g. the approval that resumed it). */
  approvals: Decision[]
}

// ---------------------------------------------------------------------------
// Decisions (human approvals / escalations)
// ---------------------------------------------------------------------------

export interface Decision {
  id: string
  taskId: string | null
  kind: 'external_action' | 'decision'
  title: string
  description: string
  payload: unknown
  payloadHash: string
  requestedBy: string
  status: 'pending' | 'approved' | 'denied'
  decidedBy: string | null
  decidedAt: string | null
  note: string | null
  createdAt: string
}

// ---------------------------------------------------------------------------
// Other records
// ---------------------------------------------------------------------------

export interface Delivery {
  id: string
  taskId: string
  revision: number
  attempt: number
  artifact: ArtifactRef
  checks: CheckResult[]
  unresolved: string[]
  evidence: string | null
  createdBy: string
  createdAt: string
}

/** The exact version a verification checked. */
export interface VerificationSubject {
  deliveryId: string
  revision: number
  attempt: number
  kind: string
  /** sha256 of the stored inline content (text deliveries). */
  contentSha256: string | null
  /** The commit SHA (code deliveries). */
  commit: string | null
  /** The checks recorded with the delivery. */
  checks: CheckResult[]
}

export interface VerificationRecord {
  id: string
  taskId: string
  deliveryId: string | null
  verdict: 'pass' | 'fail'
  criteria: CriterionResult[]
  subject: VerificationSubject | null
  evidence: string | null
  createdBy: string
  createdAt: string
}

export interface EventRecord {
  seq: number
  id: string
  taskId: string | null
  type: string
  actor: string
  data: Record<string, unknown>
  createdAt: string
}

export interface WorkerInfo {
  id: string
  name: string
  roles: string[]
  runner: string
  status: 'online' | 'offline'
  startedAt: string
  heartbeatAt: string
  meta: Record<string, unknown>
}

/**
 * Read-only snapshot of outstanding claimable work, computed by
 * Store.demandSummary for the worker pool: how many claims claimNext could
 * hand out right now, which roles they would run as, and who delivered each
 * verify-claimable task (so the pool can ensure an independent verifier).
 */
export interface DemandSummary {
  /** Tasks in planning/ready that claimNext could hand an execute claim for right now. */
  executeClaimable: number
  /** Delivered tasks that claimNext could hand a verify claim for right now. */
  verifyClaimable: number
  /** Distinct roles those claims would run as (planner / verifyRole / task role). */
  rolesNeeded: string[]
  /** verify-claimable task id -> latest delivery's createdBy ('' when none). */
  verifyDeliverers: Record<string, string>
  /**
   * Agents holding an active claim, across all projects. Their work is already
   * excluded from the claimable counts, so they must not count as capacity too.
   */
  busyAgents: string[]
  /** Every claim counted above, with what the claim-time guards need to judge a worker against it. */
  items: ClaimCandidate[]
}

export interface ExternalAction {
  id: string
  taskId: string | null
  idempotencyKey: string
  kind: string
  payload: unknown
  status: 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'unknown'
  result: unknown | null
  decisionId: string | null
  createdAt: string
  updatedAt: string
}

// ---------------------------------------------------------------------------
// Telemetry (runs table) & purge
// ---------------------------------------------------------------------------

/** One finished agent run (completed, stale, released, or expired claim). */
export interface RunRecord {
  id: string
  taskId: string
  claimId: string
  step: Step
  role: string
  roleVersion: string | null
  agentId: string
  runner: string | null
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  turns: number | null
  durationMs: number | null
  outcomeStatus: string
  transition: string | null
  sessionId: string | null
  createdAt: string
}

export interface RoleStats {
  role: string
  roleVersion: string | null
  runs: number
  executeRuns: number
  verifyRuns: number
  delivered: number
  failed: number
  blocked: number
  scopeMismatch: number
  awaitingApproval: number
  planned: number
  verifyPass: number
  verifyFail: number
  staleOrReleased: number
  totalCostUsd: number
  totalInputTokens: number
  totalOutputTokens: number
  avgDurationMs: number | null
  costPerDelivered: number | null
}

export interface TaskCost {
  taskId: string
  runs: number
  costUsd: number
  inputTokens: number
  outputTokens: number
  subtree: { tasks: number; runs: number; costUsd: number; inputTokens: number; outputTokens: number }
}

export interface PurgeResult {
  dryRun: boolean
  cutoff: string
  states: TaskState[]
  taskIds: string[]
  counts: Record<string, number>
  skipped: { id: string; reason: string }[]
  /** The project the purge was limited to; null = every project. */
  project?: string | null
}

// ---------------------------------------------------------------------------
// Event types (append-only log vocabulary)
// ---------------------------------------------------------------------------

export const EVENT = {
  TASK_CREATED: 'task.created',
  TASK_STATE: 'task.state',
  TASK_REVISED: 'task.revised',
  CLAIM_CREATED: 'claim.created',
  CLAIM_RELEASED: 'claim.released',
  CLAIM_EXPIRED: 'claim.expired',
  CHECKPOINT_SAVED: 'checkpoint.saved',
  DELIVERY_RECORDED: 'delivery.recorded',
  VERIFICATION_RECORDED: 'verification.recorded',
  PRESENTATION_RECORDED: 'presentation.recorded',
  DECISION_REQUESTED: 'decision.requested',
  DECISION_RESOLVED: 'decision.resolved',
  WORKER_ONLINE: 'worker.online',
  WORKER_OFFLINE: 'worker.offline',
  ACTION_ENQUEUED: 'action.enqueued',
  ACTION_RESOLVED: 'action.resolved',
  // Worker-pool audit rows (appended with task_id null — global, not per-task).
  POOL_WORKER_STARTED: 'pool.worker.started',
  POOL_WORKER_STOPPED: 'pool.worker.stopped',
  POOL_BLOCKED: 'pool.blocked',
  RUN_RECORDED: 'run.recorded',
  PURGE: 'purge',
  // One cleanup apply (records, stale workers, workspaces), task_id null.
  CLEANUP: 'cleanup',
  // Project registry rows (task_id null).
  PROJECT_REGISTERED: 'project.registered',
  PROJECT_UPDATED: 'project.updated',
  PROJECT_ARCHIVED: 'project.archived',
  PROJECT_UNARCHIVED: 'project.unarchived',
  PROJECT_FORGOTTEN: 'project.forgotten',
  SETTING_CHANGED: 'setting.changed',
  // Project code delivery (git-delivery.ts).
  BASE_PINNED: 'delivery.base_pinned',
  INTEGRATION_RECORDED: 'integration.recorded',
  INTEGRATION_CONFLICT: 'integration.conflict',
  RESULT_PUBLISHED: 'result.published',
  NOTE: 'note',
} as const
export type EventType = (typeof EVENT)[keyof typeof EVENT]
