import { createHash } from 'node:crypto'
import { PLANNER_ROLE, type Assignment, type Delivery, type PinnedRole, type VerificationRecord } from '@maop/core'

/**
 * Extra shared-record material the Worker queries and passes in, keeping this
 * module pure (no store access): dependency summaries, prior attempts, and the
 * delivery under verification.
 */
export interface PromptExtras {
  /** One line per dependency task: id, title, state, latest delivery summary. */
  depSummaries?: string[]
  /** Prior deliveries for this task (rework context when attempt > 1). */
  priorDeliveries?: Delivery[]
  /** Prior verification results (rework must see why it failed). */
  priorVerifications?: VerificationRecord[]
  /** For verify steps: the delivery being verified. */
  deliveryToVerify?: Delivery
  /** For planning: the catalog roles a plan may assign. */
  availableRoles?: { name: string; description: string }[]
  /** For planning: how much depth and work budget this branch has left. */
  planningBudget?: PlanningBudget
  /** For planning: why earlier plans for this task were rejected or stopped. */
  planFeedback?: string[]
  /** The task has planned children: its result is checked against its own criteria. */
  isParent?: boolean
  /** For replanning: the children this task already has, by key. */
  existingChildren?: { key: string; title: string; state: string }[]
  /** Project code: what the workspace holds (base, branch, merged prerequisites). */
  workspaceNotes?: string[]
}

/** How much planning this branch has left (core config.planning). */
export interface PlanningBudget {
  /** This task's depth: 0 for the root. It plans at level depth + 1. */
  depth: number
  maxDepth: number
  /** Generated briefs and tasks already in this intake's tree, excluding the root. */
  tasksUsed: number
  maxTasksPerIntake: number
}

function planningContract(
  roles: { name: string; description: string }[],
  budget?: PlanningBudget,
  feedback: string[] = [],
  existing: { key: string; title: string; state: string }[] = []
): string[] {
  const level = budget ? budget.depth + 1 : 1
  const lastLevel = budget ? level >= budget.maxDepth : false
  return [
    'You are PLANNING this task. First decide its size from the WORK, by whether you can define executable work from the context you have, the outcomes, scope, dependencies and the project limits. Document length alone never decides size: a long, fully specified change can be a single task, and a short brief can need several planning passes.',
    '- "single": one catalog role can deliver one bounded outcome with the available context, clear acceptance criteria and a feasible execution budget. Route it directly: plan = { "assessment": {...}, "role": "<role>", "deliverable": "<the expected artifact>" } with no children.',
    '- "flat": you can specify every necessary task now, each with a role, bounded scope, acceptance criteria and dependencies. Use one plan even if it has several tasks or roles. No briefs.',
    '- "oversized": at least one substantial outcome still needs its own plan before its executable tasks can be specified confidently. Make that outcome a child brief ("kind": "brief", no role); it goes through its own planning pass. Other branches can be executable tasks right away.',
    '- When progress depends on the owner (choosing an outcome, changing scope, granting approval), a choice only the owner can make: return status "awaiting_approval" with the specific decision instead of a plan. For missing source material: return status "blocked" with a blocker naming what is missing.',
    '',
    'Return status "delivered" with plan = { "assessment": { "size": "single"|"flat"|"oversized", "rationale": "<why this size>" }, "parent": {...}, "children": [...], "notes"? }.',
    '"parent" says how THIS task closes once every child is verified:',
    '- { "mode": "assemble" } when its only job is to collect the verified child outputs: MAOP assembles them itself, no role needed. The assembled result is each verified child\'s content, in plan order, under its title, with links to the exact versions.',
    '- { "mode": "combine", "role": "<role>" } when the outputs need real work to become the deliverable (for example a tech-writer turning three pages into one guide). Also set "deliverable" if this task has none.',
    'Either way an independent verifier then checks the result against THIS task\'s own acceptance criteria.',
    '',
    'Every child is a complete handoff, or the whole plan is rejected:',
    '- "key": a short, stable, plan-local name such as "upload". Keep the same key for the same assignment if you plan again.',
    '- "kind": "task" (executable now, with a role) or "brief" (needs its own planning pass, no role)',
    '- title, outcome (what done means, in prose), and role for a task',
    '- deliverable (tasks): the expected artifact, in prose (for example "the command reference as Markdown text in artifact.content")',
    '- scope: { "notes": "what is in and out of bounds" } (plus repo, paths or constraints where they apply)',
    '- acceptanceCriteria: observable checks, each a string or a reference by id to one of THIS task\'s criteria or the source PRD\'s, such as { "ref": "AC-1" } or { "ref": "PRD-1" }',
    '- requirements: the source requirements this child serves (PRD section names or criterion ids)',
    '- owner: copy the accountable owner of this task. A child without an owner is never dispatched.',
    "- project: leave it out; children inherit this task's project. The source PRD reference is copied to every child.",
    '- "dependsOn": keys of sibling children (new or existing) whose verified output this child consumes. Use keys, never task ids.',
    '',
    "Children without a dependency between them run in parallel. Add a dependency only when one child consumes the other's output.",
    'Each child runs in its own empty workspace unless it has a repository in scope. A dependent child receives the artifact summary and inline content of each dependency, so ask for text deliverables to be returned in artifact.content.',
    "In a project with a repository, every code task works on its own branch from the project's pinned base. A code task that dependsOn another starts with that prerequisite's verified commit already merged into its workspace, so it can build on it. When every child is verified, MAOP merges the children's verified commits onto one integration branch and verifies the integrated commit against THIS task's criteria: children that do not depend on each other must not change the same lines, or the integration conflicts and stops for the owner.",
    ...(budget
      ? [
          '',
          `Limits: this is planning level ${level} of ${budget.maxDepth}; this intake has room for ${Math.max(0, budget.maxTasksPerIntake - budget.tasksUsed)} more briefs and tasks.`,
          ...(lastLevel ? ['You may not create briefs at this depth: specify executable tasks, or return "blocked" naming what cannot be specified.'] : []),
        ]
      : []),
    ...(existing.length
      ? [
          '',
          'This task was planned before. Its existing children, by key:',
          ...existing.map((c) => `- "${c.key}": ${c.title} (${c.state})`),
          'Omit an existing child to keep it unchanged: list only the children to add, under NEW keys. Do not repeat an existing key with a changed assignment (that plan is rejected); to replace a child that can no longer finish, add its replacement under a new key.',
        ]
      : []),
    ...(feedback.length ? ['', 'An earlier plan for this task did not apply. Fix this before planning again:', ...feedback.map((f) => `- ${f}`)] : []),
    '',
    ...(roles.length ? ['Available roles:', ...roles.map((r) => `- ${r.name}: ${r.description}`)] : []),
  ]
}

const FENCE = '```'

function section(title: string, body: string[]): string[] {
  if (body.length === 0) return []
  return [`## ${title}`, ...body, '']
}

function renderDelivery(d: Delivery): string[] {
  const lines = [
    `- Attempt ${d.attempt} (revision ${d.revision}) by ${d.createdBy} at ${d.createdAt}:`,
    `  - Artifact (${d.artifact.kind}): ${d.artifact.summary}`,
  ]
  if (d.artifact.repo) lines.push(`  - Repo: ${d.artifact.repo}`)
  if (d.artifact.branch) lines.push(`  - Branch: ${d.artifact.branch}`)
  if (d.artifact.commit) lines.push(`  - Commit: ${d.artifact.commit}`)
  if (d.artifact.paths?.length) lines.push(`  - Paths: ${d.artifact.paths.join(', ')}`)
  if (d.artifact.content) lines.push(`  - Content:`, indent(d.artifact.content, '    '))
  for (const l of d.artifact.links ?? []) {
    lines.push(`  - Includes verified work: "${l.title}" (task ${l.taskId}, delivery ${l.deliveryId}, attempt ${l.attempt}) — ${l.summary}`)
  }
  for (const c of d.checks) lines.push(`  - Check "${c.name}": ${c.status}${c.detail ? ` — ${c.detail}` : ''}`)
  if (d.unresolved.length) lines.push(`  - Unresolved: ${d.unresolved.join('; ')}`)
  if (d.evidence) lines.push(`  - Evidence: ${d.evidence}`)
  return lines
}

function renderVerification(v: VerificationRecord): string[] {
  const lines = [`- Verdict ${v.verdict.toUpperCase()} by ${v.createdBy} at ${v.createdAt}:`]
  for (const c of v.criteria) {
    lines.push(`  - [${c.status}] ${c.criterion}${c.evidence ? ` — ${c.evidence}` : ''}`)
  }
  if (v.evidence) lines.push(`  - Evidence: ${v.evidence}`)
  return lines
}

function indent(text: string, pad: string): string {
  return text
    .split('\n')
    .map((l) => pad + l)
    .join('\n')
}

const OUTCOME_FIELDS = [
  '- status (REQUIRED): "delivered" | "blocked" | "awaiting_approval" | "scope_mismatch" | "failed"',
  '- artifact: what you produced — { kind: "git"|"files"|"text"|"none", summary: <required, prose>, repo?, branch?, commit?, paths?: [string], content? }',
  '- checks: checks you ran — [{ name, status: "pass"|"fail"|"skipped", detail? }]',
  '- unresolved: open items the verifier or next worker must know — [string]',
  '- evidence: prose or pointers backing your checks',
  '- verification: verify step only — { verdict: "pass"|"fail", criteria: [{ id, status: "pass"|"fail"|"unchecked", evidence }] }, one entry per recorded criterion id',
  '- blocker: required with status "blocked" — { reason, needs?, ownerHint?, revisitAt? }',
  '- approval: required with status "awaiting_approval" — { title, description, kind: "external_action"|"decision", payload? }',
  '- plan: planner role only — { children: [task specs], role?, notes? }',
  '- checkpoint: any JSON a replacement worker could resume from',
  '- notes: free-form notes',
  '- usage: { inputTokens?, outputTokens?, costUsd?, numTurns?, sessionId?, model?, runner? } — model and runner are normally filled in by the runner; you may omit them',
]

const EXAMPLE_DELIVERED = `${FENCE}json
{
  "status": "delivered",
  "artifact": {
    "kind": "git",
    "summary": "Implemented the rate limiter with unit tests",
    "branch": "task/t_abc123",
    "commit": "8f2c91d",
    "paths": ["src/limit.ts", "test/limit.test.ts"]
  },
  "checks": [{ "name": "npm test", "status": "pass", "detail": "42 passing" }],
  "unresolved": []
}
${FENCE}`

const EXAMPLE_AWAITING = `${FENCE}json
{
  "status": "awaiting_approval",
  "approval": {
    "title": "Send the release announcement email",
    "description": "Draft is ready at drafts/release.md. Sending external mail is reserved for a human decision.",
    "kind": "external_action"
  },
  "checkpoint": { "draft": "drafts/release.md" }
}
${FENCE}`

/**
 * Compose the complete written handoff for one assignment (guiding principle 1):
 * everything the agent needs is in this prompt — it has no access to the store.
 */
export function buildPrompt(assignment: Assignment, role: PinnedRole, extras: PromptExtras = {}): string {
  const { task, claim, checkpoint, approvals } = assignment
  const step = claim.step
  const lines: string[] = []

  lines.push(`# Task handoff: ${task.title}`, '')
  lines.push(
    `You are acting as role "${role.config.name}" (version ${role.version.slice(0, 12)}) on step **${step}** of task ${task.id}.`,
    ''
  )

  lines.push(...section('Task', [
    `- Task id: ${task.id} (project: ${task.project})`,
    `- Revision: ${task.revision} · Attempt: ${claim.attempt} of ${task.maxAttempts}`,
    `- Desired outcome (what done means): ${task.outcome || task.title}`,
    `- Accountable owner: ${task.owner || 'unassigned'}`,
  ]))

  // Never empty: the handoff contract keeps a task without recorded criteria
  // from being claimed. Each criterion carries its stable id.
  const criteria = task.acceptanceCriteria.map((c) => `- [${c.id}] ${c.text}${c.source ? ` (source: ${c.source})` : ''}`)
  lines.push(...section('Acceptance criteria', criteria))
  if (task.deliverable) lines.push(...section('Expected deliverable', [task.deliverable]))

  const scopeLines: string[] = []
  if (task.scope.repo) scopeLines.push(`- Repository: ${task.scope.repo}`)
  if (task.scope.branch) scopeLines.push(`- Branch: ${task.scope.branch}`)
  else if (task.scope.repo) scopeLines.push(`- Branch: task/${task.id}`)
  if (task.scope.paths?.length) scopeLines.push(`- Paths you may touch: ${task.scope.paths.join(', ')}`)
  for (const c of task.scope.constraints ?? []) scopeLines.push(`- Constraint: ${c}`)
  if (task.scope.notes) scopeLines.push(`- Notes: ${task.scope.notes}`)
  scopeLines.push('- Work only inside this scope. Work that falls outside it is a scope mismatch, not an invitation.')
  lines.push(...section('Scope', scopeLines))
  if (extras.workspaceNotes?.length) lines.push(...section('Workspace', extras.workspaceNotes.map((n) => `- ${n}`)))

  if (task.context.length) {
    lines.push(...section('Context references', task.context.map((c) => `- ${c}`)))
  }

  if (extras.depSummaries?.length) {
    lines.push(...section('Dependency results', extras.depSummaries.map((s) => (s.startsWith('-') ? s : `- ${s}`))))
  }

  if (claim.attempt > 1 && (extras.priorDeliveries?.length || extras.priorVerifications?.length)) {
    const prior: string[] = [
      'This is rework. Earlier attempts and why they did not pass:',
      '',
    ]
    for (const d of extras.priorDeliveries ?? []) prior.push(...renderDelivery(d))
    if (extras.priorVerifications?.length) {
      prior.push('', 'Verification feedback (address every failed criterion):')
      for (const v of extras.priorVerifications) prior.push(...renderVerification(v))
    }
    lines.push(...section('Prior attempts', prior))
  }

  if (checkpoint != null) {
    lines.push(...section('Saved checkpoint', [
      'A previous worker saved this resumable progress. Reuse completed results instead of redoing them:',
      FENCE + 'json',
      JSON.stringify(checkpoint, null, 2),
      FENCE,
    ]))
  }

  if (approvals.length) {
    lines.push(...section('Approved decisions', approvals.map((a) =>
      `- [${a.kind}] "${a.title}" — approved by ${a.decidedBy ?? 'unknown'}${a.note ? ` (note: ${a.note})` : ''}`
    )))
  }

  if (step === 'execute' && claim.role === PLANNER_ROLE) {
    lines.push(...section('Your step: plan', planningContract(extras.availableRoles ?? [], extras.planningBudget, extras.planFeedback, extras.existingChildren)))
  }
  if (step === 'verify' && extras.deliveryToVerify) {
    const d = extras.deliveryToVerify
    const version =
      d.artifact.kind === 'git'
        ? `commit ${d.artifact.commit ?? '(none)'} with checks ${d.checks.map((c) => `${c.name}=${c.status}`).join(', ') || '(none)'}`
        : d.artifact.content !== undefined
          ? `stored content sha256 ${createHash('sha256').update(d.artifact.content).digest('hex')}`
          : `artifact kind ${d.artifact.kind}`
    lines.push(...section('Exact version under verification', [`- Delivery ${d.id} (revision ${d.revision}, attempt ${d.attempt}): ${version}`]))
  }

  if (step === 'verify') {
    const verifyLines = [
      'You are VERIFYING a delivery, not fixing it. Do not modify the deliverable.',
      'Read the delivered version from its source, confirm it belongs to this task revision, and check it against EACH acceptance criterion listed above.',
      'Report exactly one result per criterion id listed above: { "id": "<id>", "status": "pass" | "fail" | "unchecked", "evidence": "<what you observed in THIS delivery>" }.',
      'Do not add, rename, or drop criteria, and do not derive new ones from the outcome or the source document. If a criterion cannot be checked, mark it unchecked and say why: the task then cannot be verified.',
      'Evidence must come from the exact delivery below: its stored content for inline text, its commit for code.',
      ...(extras.isParent
        ? ["Check this result against THIS task's own acceptance criteria and the original source (context doc: references), not the children's criteria."]
        : []),
      'Finish with status "delivered" and a `verification` object carrying your verdict and per-criterion results.',
    ]
    if (extras.deliveryToVerify) {
      verifyLines.push('', 'The delivery under verification:')
      verifyLines.push(...renderDelivery(extras.deliveryToVerify))
    }
    lines.push(...section('Your step: verify', verifyLines))
  } else if (claim.role !== PLANNER_ROLE) {
    lines.push(...section('Your step: execute', [
      'Do the work described above, within scope, until the acceptance criteria are met or you hit a boundary.',
      'Save resumable progress in the `checkpoint` field of your outcome so a replacement worker can pick up where you stopped.',
      'If you need something you do not have (a capability, a source, a permission), stop and report status "blocked" with a blocker.',
      'If an action is reserved for a human (external messages, spending), prepare it, do NOT perform it, and report status "awaiting_approval" with an approval request.',
      'If the required work falls outside your role boundary, save progress and report status "scope_mismatch".',
    ]))
  }

  lines.push(...section('Outcome protocol (REQUIRED)', [
    'When you finish, report exactly one JSON object describing your outcome. Deliver it BOTH ways:',
    '1. Write it to the file `.maop/outcome.json` in the workspace root (this copy wins).',
    '2. Echo it as the final fenced ```json code block of your last message.',
    '',
    'Fields:',
    ...OUTCOME_FIELDS,
    '',
    'Example — delivered with a git artifact:',
    EXAMPLE_DELIVERED,
    '',
    'Example — paused for human approval:',
    EXAMPLE_AWAITING,
  ]))

  return lines.join('\n')
}

/**
 * The role's instructions plus a short boundary reminder, appended to the
 * runner's system prompt (principle 5: specialization comes from the assignment).
 */
export function buildSystemPromptAppend(role: PinnedRole): string {
  const c = role.config
  const parts: string[] = []
  if (c.instructions.trim()) parts.push(c.instructions.trim())
  const owns = c.owns.length ? c.owns.join(', ') : 'nothing declared'
  const handsOff = c.handsOff.length ? c.handsOff.join(', ') : 'nothing declared'
  parts.push(
    [
      `Role boundary — you are "${c.name}". You own: ${owns}. You hand off: ${handsOff}.`,
      'If the work required falls outside this boundary or the task scope, do not do it:',
      'save your progress and finish with status "scope_mismatch", explaining the mismatch in notes.',
      'Never widen the task scope yourself.',
    ].join(' ')
  )
  return parts.join('\n\n')
}
