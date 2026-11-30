# Oversized PRD Planning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One PRD released through normal intake is planned as deeply as it needs: briefs get their own planning passes, ready work runs in parallel, and each parent closes only when an independent verifier passes it against its own criteria. Interruptions stay on their branch.

**Architecture:** The work tree stays in the `tasks` table: `parent_id` links, plus three new columns (`lineage`, `plan_key`, `closing`) and a `plans` table recording every planning decision. Plan application in `Store.completeExecute` becomes idempotent: children are matched by `(parent_id, plan_key)`. It is also bounded by per-intake limits passed in from config. Parents close by assembly (store-built delivery, no agent) or combination (owning role), and both are then verified. A tree API feeds a new dashboard Map view and the demo evidence checks.

**Tech Stack:** TypeScript (Node ≥ 20, tsx), better-sqlite3, zod, Hono, vitest; dashboard is plain JS.

**Spec:** `docs/prd/oversized-prd-planning.md` (the product baseline). Also: `docs/spec/task-records.md` §2 (the handoff contract, commit `7970d95`) and §6.2 (the parent-closing rule recorded 2026-11-29).

**Execution:** Native. An independent review after Tasks 1–6, then a final branch review.

**Builds on the handoff fix (`7970d95`):** every brief and task in the tree is held to `assessHandoff` (criteria with stable ids, scope, pinned sources, prerequisites; execution also needs a role and deliverable). Plan children may reference PRD criteria by id. That commit took schema v3, so this plan's migration is **v4**.

## Global Constraints

- Size is decided by the planner from the work, never by document length ("Document length alone never determines the planning path").
- Every child brief and task inherits the project by default and links to its parent, the source PRD revision, and relevant requirements.
- Child briefs carry their own outcome, scope, and acceptance criteria. Executable tasks also name a catalog role and prerequisites.
- Record why the planner chose a task, a flat plan, or a child brief.
- Resolve prerequisite names to task records and reject missing or circular dependencies.
- Applying a plan again after a retry preserves the existing work tree and creates no duplicate children.
- Dependent execution is held until prerequisites are **verified** (`DEP_SATISFIED_STATES`, unchanged).
- Assemble parent: MAOP builds the delivery from the exact verified child outputs, without an execution agent. Combine parent: the owning role produces it. In both cases an independent verifier checks it against the parent's own criteria (and the PRD context). A failed criterion keeps the parent open.
- Limits are configurable per project (`planning` in `maop.config.json`). Approved defaults:
  - `maxDepth: 3` planning levels, root at level 1. A task at depth `d` (root `d = 0`) plans at level `d + 1`, and may create briefs only while `d + 1 < maxDepth`.
  - `maxTasksPerIntake: 40` generated briefs and tasks per intake, excluding the root.
  - `maxPlanningRounds: 3` distinct planning rounds per task revision.

  Replays consume no budget.
- Oversized means: some outcome needs its own planning pass before its executable tasks can be specified. It is never decided by length.
- New plans (those with an `assessment`) use an explicit stable `key` on every child. An identical replay changes nothing. A changed assignment under an existing key is rejected, naming the key: it needs an explicit revision of that child (`maop task revise`) or a replacement under a new key.
- The pinned source PRD (the root's versioned `doc:` references) is available to every descendant and verifier. The store copies missing root `doc:` references into each child's `context` at plan application.
- Release demonstration: nobody resubmits a child brief, starts a worker, or repairs dependencies by hand.

## Review Focus

1. **Replanning while children run.** A replan that names existing keys must leave those children's state, claims, and revision untouched, and add only the new keys. *Test: Task 3, `replan keeps running children untouched`.*
2. **`dependsOn` naming a non-sibling** (a cousin's key, or a task id). Reject the plan with the unknown key named, never drop the dependency silently. *Test: Task 2, `rejects dependsOn outside the sibling set`.*
3. **A canceled or failed child under an assemble parent.** The parent can never satisfy its deps. It must become `blocked` and name the child, not wait silently in `tasked`. *Test: Task 6, `an assemble parent names a child that can no longer finish`.*
4. **The work limit across replans.** Reused children must not count twice against `maxTasksPerIntake`. *Test: Task 4, `reused children do not consume the work budget`.*
5. **Upgrading a v3 database with existing trees.** Legacy rows get `lineage` null and are treated as roots or depth-unknown (depth computed from `parent_id`). Planning on them still works. *Test: Task 1, `opens a v2 database and computes depth for legacy rows`.*

---

### Task 1: Work-tree record (schema v3, lineage, plans table)

**Files:**
- Modify: `packages/core/src/schema.ts` (SCHEMA_VERSION 3 → 4; new `ADDED_COLUMNS` and the `plans` table)
- Modify: `packages/core/src/store.ts` (constructor migration, `rowToTask`, `createTask`, new reads)
- Modify: `packages/core/src/types.ts` (Task fields, `TaskLineage`, `PlanRecord`)
- Test: `packages/core/test/store.tree.test.ts`

**Interfaces:**
- Produces:
  - `TaskLineage = { rootId: string; rootRevision: number; depth: number; requirements: string[] }`
  - `Task.lineage: TaskLineage | null`, `Task.planKey: string | null`, `Task.closing: 'assemble' | 'combine' | null`
  - `PlanRecord = { id; taskId; revision; attempt; size: 'single'|'flat'|'oversized'|'unstated'; rationale: string; status: 'applied'|'replayed'|'stopped'; planHash: string; children: { key: string; taskId: string; reused: boolean }[]; stopReason: string | null; createdBy; createdAt }`
  - `Store.listPlans(taskId: string): PlanRecord[]`, `Store.rootOf(taskId: string): Task`, `Store.descendants(rootId: string): Task[]` (breadth-first, excludes the root), `Store.depthOf(task: Task): number` (lineage.depth, else counted through `parent_id`)
  - Internal: `Store.createTask(input, actor, opts: { hold?; parent?: Task; planKey?: string; requirements?: string[] })`. With `parent`, lineage = `{ rootId: parent.lineage?.rootId ?? parent.id, rootRevision: parent.lineage?.rootRevision ?? parent.revision, depth: depthOf(parent) + 1, requirements }`.

- [ ] **Step 1: Write failing tests** in `store.tree.test.ts`:
  - `children record root, root revision, depth and requirements`: create a root, plan two children through `completeStep` (existing plan path) with `requirements: ['R1']`, and assert `child.lineage` equals `{ rootId: root.id, rootRevision: 1, depth: 1, requirements: ['R1'] }`. A grandchild via a brief gets `depth: 2` and the same `rootId`.
  - `opens a v3 database and computes depth for legacy rows`: create a store, drop the v4 columns' meaning by writing a parent/child pair with `lineage` NULL and `meta.schema_version = '3'`, reopen it, and assert `meta.schema_version === '4'`, `getTask(child).lineage === null`, `depthOf(child) === 1`, and `rootOf(child).id === parent`.
  - `descendants lists the whole tree breadth-first`.
- [ ] **Step 2: Run** `npx vitest run store.tree`. Expected: FAIL (`lineage` undefined).
- [ ] **Step 3: Implement.** Through `ADDED_COLUMNS`, add `tasks.lineage TEXT`, `tasks.plan_key TEXT`, `tasks.plan_spec_hash TEXT` (Task 3) and `tasks.closing TEXT`, a `UNIQUE INDEX idx_tasks_plan_key ON tasks(parent_id, plan_key) WHERE plan_key IS NOT NULL`, and the `plans` table (`id, task_id, revision, attempt, size, rationale, status, children JSON, stop_reason, created_by, created_at`, index on `task_id`). The guarded-ALTER migration from `7970d95` builds fresh and upgraded databases the same way. Create the unique index after the columns exist.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass (existing tests unaffected; `lineage` is null for non-plan tasks).
- [ ] **Step 5: Commit** `feat(core): durable work tree — lineage, plan keys, plans table (schema v3)`.

### Task 2: Plan contract v2 (assessment, kinds, parent closing, validation)

**Files:**
- Modify: `packages/core/src/types.ts` (`PlanChildSchema`, `PlanOutputSchema`, new schemas)
- Test: `packages/core/test/plan-schema.test.ts`

**Interfaces:**
- Produces:
  - `PlanChildSchema` adds `kind: z.enum(['task','brief']).optional()` (resolved kind = `kind ?? (role ? 'task' : 'brief')`) and `requirements: z.array(z.string()).default([])`. `key` stays optional; a child's identity is `key ?? title` (`planChildKey(child)`, exported).
  - `PlanAssessmentSchema = z.object({ size: z.enum(['single','flat','oversized']), rationale: z.string().min(1) })`, plus `PlanOutputSchema.assessment` (optional: legacy plans record `'unstated'`).
  - `ParentClosingSchema = z.discriminatedUnion('mode', [z.object({ mode: z.literal('assemble') }), z.object({ mode: z.literal('combine'), role: z.string().min(1) })])`, plus `PlanOutputSchema.parent` (optional). Legacy rule: `role` + children with no `parent` means `{ mode: 'combine', role }`.
  - `resolvedClosing(plan): ParentClosing | null`, exported.
  - `orderPlanChildren` (existing) keys off `planChildKey`, and accepts `existingKeys: ReadonlySet<string>` so `dependsOn` may name an existing sibling (Task 3).

- [ ] **Step 1: Write failing tests** (each asserts `WorkerOutcomeSchema.safeParse(...).success` and the message):
  - `single needs a role and no children`; `flat must not contain briefs`; `oversized needs at least one brief`
  - `a task child needs a role and at least one acceptance criterion`; `a brief needs an outcome and at least one acceptance criterion`
  - `a plan with children needs a parent closing, or a legacy role`
  - `rejects dependsOn outside the sibling set`: `dependsOn: ['t_123']` and `dependsOn: ['cousin']` both fail with `unknown key "…"`
  - `legacy role + children resolves to combine` via `resolvedClosing`
- [ ] **Step 2: Run** `npx vitest run plan-schema`. Expected: FAIL.
- [ ] **Step 3: Implement** with `superRefine` on `PlanOutputSchema`, using the messages above verbatim in the tests. Rules apply to `assessment` only when it is present. The kind rules apply to every child.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass. Existing demo fixtures use role-bearing children plus `role`, so they resolve to `combine` and stay valid.
- [ ] **Step 5: Commit** `feat(core): plan contract v2 — size assessment, task/brief kinds, parent closing`.

### Task 3: Idempotent plan application

**Files:**
- Modify: `packages/core/src/store.ts` (planned branch of `completeExecute`; extract `applyPlan`)
- Test: `packages/core/test/store.apply-plan.test.ts`

**Interfaces:**
- Consumes: Task 1 columns/`createTask` opts; Task 2 schemas.
- Produces:
  - `private applyPlan(claim, task, plan, who, limits): { transition: 'planned' | 'routed' | 'plan_stopped' }`. It writes one `plans` row per call, and `task.state` event data carries `{ plan: true, size, children, reused }`.
  - `Store.requestReplan(taskId: string, actor: string, reason: string): Task | null`. A non-terminal task with children goes to `planning`, keeping its children, and a `task.state` event records `{ replan: true, reason }`.

- [ ] **Step 1: Write failing tests:**
  - `single routes the task straight to its role`: plan `{ assessment: { size: 'single', … }, role: 'implementer' }` with no children. The task goes `tasked` with `role` set, and the plans row is `size: 'single'`.
  - `records size and rationale for every plan`
  - `an identical replay changes nothing and consumes no round`: apply, `requestReplan`, and apply the same plan again. Expect the same child ids, child count, child revisions and parent deps, and a plans row with `status: 'replayed'` that the round count ignores.
  - `a changed assignment under an existing key is rejected`: replay with key A's outcome changed. Expect `plan_rejected`, a note naming key A and both remedies (``maop task revise <child>`` or a new key), and no change to A.
  - `new plans need an explicit key on every child` (an `assessment` present, one child without a key: rejected).
  - `children inherit the pinned source PRD`: the root has a versioned `doc:` reference, and every child and grandchild has it in `context`.
  - `replan keeps running children untouched`: claim child A (executing), replan with keys A and C. A keeps its state, claim and revision; C is new.
  - `dependsOn may name an existing sibling's key`
  - `the parent's deps become all children, old and new, without duplicates`
  - `closing is stored on the parent`: assemble sets `closing: 'assemble'` and `role: null`; combine sets `closing: 'combine'` and `role`.
- [ ] **Step 2: Run** `npx vitest run store.apply-plan`. Expected: FAIL.
- [ ] **Step 3: Implement** `requestReplan`, then `applyPlan`. Look up existing children by `(parent_id, plan_key)`, create only the missing ones (upstream first, via `orderPlanChildren` with `existingKeys`), never revise reused children, and set `plan_key` on creation. Then union the parent's `deps`, set `closing`/`role`, refund the attempt, and return the parent to `tasked`. All of it runs in the existing `completeStep` transaction.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(core): plans apply idempotently by plan key and record their assessment`.

### Task 4: Stop conditions and replan

**Files:**
- Modify: `packages/core/src/config.ts` (`planning` block), `packages/core/src/store.ts` (`applyPlan` limits), `packages/harness/src/worker.ts` (pass limits)
- Modify: `packages/cli/src/commands/task.ts` (`maop task replan <id>`), `packages/orchestrator/src/api.ts` (`POST /api/tasks/:id/replan`)
- Test: `packages/core/test/store.limits.test.ts`

**Interfaces:**
- Produces:
  - `PlanningLimits = { maxDepth: number; maxTasksPerIntake: number; maxPlanningRounds: number }`, in `MaopConfig.planning` with defaults `3 / 40 / 3`.
  - `Store.completeStep(token, outcome, actor?, opts?: { planning?: PlanningLimits })`. Absent means the defaults. `Worker` passes `config.planning`.
  - Consumes `Store.requestReplan` (Task 3) for the CLI command and route.
  - A stopped branch is `blocked`. Its `blockedReason` starts with `Planning stopped:`, names the limit, lists the unresolved child titles, and ends with the unblock action ``raise planning.<limit> in maop.config.json, then run `maop task replan <id>` `` (or ``revise the brief so it can be planned into executable tasks``).
- Depth rule: the planning task at depth `d` is planning level `d + 1`. It may create briefs only while `d + 1 < maxDepth`.
- No-progress rule: a replan that would create no new child and set no role is stopped.

- [ ] **Step 1: Write failing tests:**
  - `a brief at the depth limit cannot create briefs`: maxDepth 2, root → brief → plan containing a brief. The brief is `blocked` with `Planning stopped: planning.maxDepth (2)`, and its sibling task is still `ready`.
  - `total work per intake is capped`: maxTasksPerIntake 3, and a root plan of 4 children is stopped. No children are created.
  - `reused children do not consume the work budget`: maxTasksPerIntake 3, a plan of 3, then a replan with the same 3 plus 0 new is not stopped by the budget. It is stopped by no-progress instead.
  - `a replan that adds nothing is stopped as no progress`
  - `distinct planning rounds per task revision are capped at 3, and replays are free`: three distinct plans are applied, an identical fourth replays, and a distinct fourth is stopped. After a spec revision of the task, the count restarts.
  - `the stop is recorded on the plans row with status stopped and the reason`
- [ ] **Step 2: Run** `npx vitest run store.limits`. Expected: FAIL.
- [ ] **Step 3: Implement** the checks at the top of `applyPlan`, before any child is created. On a stop, record the plans row and move the task to `blocked`. Wire the `replan` CLI command and route, both calling `requestReplan`.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: planning limits per intake, local branch stops, and replan`.

### Task 5: Planner handoff and plan validation in the harness

**Files:**
- Create: `packages/harness/src/plan-check.ts`
- Modify: `packages/harness/src/prompt.ts` (`planningContract`), `packages/harness/src/worker.ts`, `catalog/roles/planner/instructions.md`, `packages/catalog/src/scaffold.ts`
- Test: `packages/harness/test/plan-check.test.ts`, extend `packages/harness/test/prompt.planning.test.ts`

**Interfaces:**
- Produces:
  - `checkPlanRoles(plan: PlanOutput, catalog: Catalog): string | null`: an error naming each role absent from the catalog (task children, `role`, combine role).
  - `PromptExtras.planningBudget?: { depth: number; maxDepth: number; tasksUsed: number; maxTasksPerIntake: number }`
- Worker: a planner outcome whose `checkPlanRoles` fails is reported as `{ status: 'failed', notes: <error> }`, so the store's retry and backoff apply.

- [ ] **Step 1: Write failing tests:**
  - `unknown roles are named`; `a valid plan passes`
  - The prompt must contain `assessment`, `single`, `flat`, `oversized`, `"kind"`, `"brief"`, `parent`, `assemble`, `combine`, `requirements`, and `You may not create briefs at this depth` when `depth + 1 >= maxDepth`. It must also contain the blocker and decision guidance: ``missing source material: return status "blocked"`` and ``a choice only the owner can make: return status "awaiting_approval"``.
  - `Document length alone never decides size` appears verbatim.
- [ ] **Step 2: Run** `npx vitest run plan-check prompt.planning`. Expected: FAIL.
- [ ] **Step 3: Implement.** Rewrite `planningContract` around the four PRD sizes with their definitions, taken verbatim from the spec's "How MAOP determines size". Compute `planningBudget` in `Worker.tick` from `store.depthOf`, `store.descendants(rootOf).length` and `config.planning`. Update both planner instruction sources to match.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(harness): planner contract for sizing, briefs and closing; reject unknown roles`.

### Task 6: Parent closing (assemble, combine, verify against the PRD)

**Files:**
- Modify: `packages/core/src/store.ts` (`assembleParent`, `completeVerify` for assemble parents), `packages/orchestrator/src/orchestrator.ts` (routing), `packages/harness/src/prompt.ts` (verify section for parents)
- Modify: `docs/spec/task-records.md` §6.2 (Defined → Implemented), `docs/spec/state-machine.md` (new transitions)
- Test: `packages/core/test/store.closing.test.ts`, `packages/orchestrator/src/orchestrator.closing.test.ts`

**Interfaces:**
- Consumes: Task 3 `closing`; existing `childLinks`.
- Produces:
  - `Store.assembleParent(taskId: string, actor = 'orchestrator'): Task | null`. It records a delivery `{ kind: 'none', summary: 'Assembled from N verified child outputs', links }` with `created_by = 'maop:assembler'`, `tasked → delivered`, and no claim or run.
  - Routing in `Orchestrator.tick` step c, for `tasked` with `closing = 'assemble'`:
    - all deps satisfied → `assembleParent`;
    - any dep `failed` / `canceled` / `superseded` → `blocked` with `Child '<title>' is <state> and can no longer finish: revise the plan or run maop task replan <id>`;
    - otherwise wait.
  - Role-less `tasked` with `closing` null keeps routing to planning.
  - `completeVerify` for an assemble parent with verdict `fail` → `blocked`, with `Parent criteria unmet: <failed criteria>. Every child passed; revise the parent or replan to add the missing work.` A combine parent keeps the existing rework path.
  - The verify prompt for a task with children adds: `Check this result against THIS task's own acceptance criteria and the original source (context doc: references), not the children's criteria.`

- [ ] **Step 1: Write failing tests:**
  - `assembles a parent once every child is verified, with links and no agent run` (no `runs` row for the parent's execute step)
  - `an independent verifier passes the assembled parent, which then closes with links`
  - `each child passes but the parent stays open when its own criterion fails` (state `blocked`, reason lists the failed criterion)
  - `all children pass while the parent stays open; adding the missing work passes the original criterion`. The root's PRD-2 fails on the assembled result, so it is `blocked`. `requestReplan` with the old keys plus a new key for the missing work leaves the old children untouched. The new child is verified, the root reassembles, and an independent verifier passes PRD-2, unchanged since intake. The root is `done`, its links include the new child's exact version, and the root's criteria are still at revision 1.
  - `an assemble parent names a child that can no longer finish`
  - `a combine parent is executed by its role and verified against its own criteria`
  - `the parent verify prompt carries the PRD context and the parent-criteria instruction`
- [ ] **Step 2: Run** `npx vitest run closing`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified, then update the two spec documents.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** `feat: assemble and combine parents, both verified against their own criteria`.

### Task 7: Work-tree API and dashboard Map view

**Files:**
- Modify: `packages/core/src/store.ts` (`workTree`), `packages/orchestrator/src/api.ts` (`GET /api/tasks/:id/tree`, `GET /api/trees`), `packages/dashboard/public/app.js`, `packages/dashboard/public/index.html` (Map tab)
- Test: `packages/orchestrator/src/api.tree.test.ts`

**Interfaces:**
- Produces:
  - `WorkTreeNode = { task: Pick<Task,'id'|'title'|'state'|'role'|'closing'|'project'|'deps'|'blockedReason'> & { depth: number; kind: 'root'|'brief'|'task' }; plan: Pick<PlanRecord,'size'|'rationale'|'status'|'stopReason'> | null; waitingOn: string[]; pendingDecisions: Pick<Decision,'id'|'title'>[]; verified: { deliveryId: string; href: string } | null; children: WorkTreeNode[] }`
  - `Store.workTree(rootId: string): WorkTreeNode`
  - `GET /api/tasks/:id/tree` returns the tree of `rootOf(id)`. `GET /api/trees` lists roots that have children or are planning: `{ id, title, state, counts: Record<TaskState, number> }[]`.
  - Dashboard: a `Map` tab (`#map`), the workflow map's scope for this milestone: the work tree with statuses, dependencies, blockers, decisions and verified results. An interactive graph layout is out of scope here, and the release demo prints the same tree from the API. It lists roots; selecting one renders the nested tree with state tags, `waits for <titles>` for unmet deps, the blocker text, `decision needed` linking to `#decisions`, the plan size and rationale on hover, and `verified result` opening the delivery. Task titles open the task panel (existing `data-open-task`).
- [ ] **Step 1: Write failing tests** for both routes. The tree has the right nesting and depths. `waitingOn` names unmet deps. A pending decision appears on its node. `verified.href` resolves through `/api/deliveries/:id`. 404 for unknown ids.
- [ ] **Step 2: Run** `npx vitest run api.tree`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes and `workTree`, then the Map view (refreshes on stream events like the other views).
- [ ] **Step 4: Run** `npx vitest run && node --check packages/dashboard/public/app.js`. Expected: all pass, JS OK.
- [ ] **Step 5: Commit** `feat: work-tree API and dashboard Map view`.

### Task 8: Tree evidence and the mock one-release demo

**Files:**
- Modify: `packages/cli/src/demo-evidence.ts` (tree-aware checks), `packages/cli/src/commands/demo.ts` (`--tree`), `.github/workflows/ci.yml`, `packages/cli/src/help.ts`, `README.md`
- Test: extend `packages/cli/test/demo-evidence.test.ts`

**Interfaces:**
- Produces:
  - `evaluateTreeRun(store, rootId, opts: EvidenceOptions & { minDepth: number }): Promise<EvidenceCheck[]>`. It adds the ids `second-planning-pass` (some brief at depth ≥ 1 has an applied plan), `no-duplicates` (unique `(parent_id, plan_key)`, and no two children with equal titles under one parent), `dependent-waited` (every task with deps started after each dep's passing verification), and `closure`. `closure` means every parent with `closing` set has a passing verification by an agent other than its deliverer, recorded on a delivery whose links resolve to the exact verified child versions (reusing `checkParentLinks`).
  - `project`, `parallel`, `independent`, `pool-only` and `self-exit` cover all descendants, not just direct children.
- `maop demo --tree` (mock runner, named project `tree-demo`, zero workers, `maxWorkers: 2`) uses the PRD's example:
  - Root "Launch athlete video feedback" (oversized, assemble) plans three children:
    - brief "Video upload" (key `upload`);
    - task "Privacy notice" (independent);
    - task "Coach feedback" (`dependsOn: ['upload']`).
  - The upload brief (flat, assemble) plans two parallel tasks, "Resume interrupted transfers" and "Make video playable".
  - Each scripted through `scope.mock`.
- [ ] **Step 1: Write failing evidence tests:** one passing tree, then a failing variant per new check (no second pass, duplicate child, a dependent started early, a parent closed without independent verification).
- [ ] **Step 2: Run** `npx vitest run demo-evidence`. Expected: FAIL.
- [ ] **Step 3: Implement** the checks and `demo --tree`, and add the CI step in a fresh `$RUNNER_TEMP` directory, like `--pool`.
- [ ] **Step 4: Run** the tests, then `demo --tree` in an empty scratch directory. Expected: exit 0, every check PASS.
- [ ] **Step 5: Commit** `feat: tree evidence checks and the mock one-release demo`.

### Task 9: Interruptions stay local (integration)

**Files:**
- Test: `packages/orchestrator/src/tree.interruptions.test.ts` (uses `inProcessSpawn` from `pool.harness.ts`)

Covers: one branch hits a decision, blocker, or planning limit and shows why. Independent work continues. Retrying a plan creates no duplicate children.

- [ ] **Step 1: Write the test.** A named project with `maxDepth: 2` and a pool of 2. The root plans four branches:
  - task A returns `awaiting_approval`;
  - task B returns `blocked` (missing source material);
  - brief C returns a plan containing a brief (depth limit);
  - task D delivers.

  Assert: D reaches `done` while A, B and C are open. Resolving A's decision (approved) resumes A to `done` without changing D (same revision, state, delivery and verification ids). A has a pending decision in `/api/decisions`. B and C carry reasons (`Planning stopped: planning.maxDepth (2)` for C). The root waits, and `/api/tasks/:root/tree` shows all four states. Then `requestReplan(root)` with the same plan: the child ids and count are unchanged, and A–D keep their states.
- [ ] **Step 2: Run** `npx vitest run tree.interruptions`. Expected: PASS if Tasks 1–7 are correct. Any failure is a defect in the owning task; fix it there, not in this test.
- [ ] **Step 3: Commit** `test: interruptions stay on their branch`.

### Task 10: Live sizing check and live release demonstration

**Files:**
- Create: `examples/sizing/long-bounded.md`, `examples/sizing/multi-task.md`, `examples/sizing/short-broad.md`, `examples/oversized-prd.md`
- Modify: `packages/cli/src/commands/demo-live.ts` (`--live --sizing`, `--live --tree`), `README.md`, `docs/intake.md`

**Fixture requirements:**
- `long-bounded.md` is over 1500 words, all describing a single documentation change with inline deliverables.
- `multi-task.md` fully specifies three inline documents and their order.
- `short-broad.md` is under 150 words, describing a launch whose parts need their own discovery.
- `oversized-prd.md` contains one outcome that needs its own plan plus independent and dependent work, all inline text (no repo, no web). It must keep a live run near the cost of the current live demo.

**Behavior:**
- `--live --sizing` releases each sizing fixture through `maop intake --dispatch` in its own subdirectory and runs until that root's first `plans` row exists. For `short-broad`, it runs until the brief's own plan exists, then cancels the remaining work. Expected sizes: `single`, `flat`, `oversized` plus a second planning pass. It prints each recorded rationale, and exits non-zero on any mismatch.
- `--live --tree` releases `oversized-prd.md` in the named project `launch-docs`, with zero workers and `maxWorkers: 2`. It passes only if `evaluateTreeRun` (with `minDepth: 1`) and `live-runner` pass, and `GET /api/tasks/:root/tree` returns every descendant with its final state. It prints the Map URL. The demo never revises, resubmits, or starts anything itself.

- [ ] **Step 1: Write the fixtures and the two modes.**
- [ ] **Step 2: Run** `--live --sizing`, then `--live --tree` with the dashboard client script connected through shutdown (as for PR #1). Expected: both exit 0, with 0 store-after-close errors.
- [ ] **Step 3: Commit** `feat: live sizing check and live oversized-PRD release demonstration`.
