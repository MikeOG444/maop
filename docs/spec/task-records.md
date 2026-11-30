# Task and Result Records

This document is the normative contract for MAOP's task and result records: the fields a task carries, what "complete enough to dispatch" means, how source material and evidence are referenced, how revisions are versioned, what each result record is evidence of, and how routing decisions, plans, and child assignments stay linked so a finished task can be reconstructed from the shared record alone. The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be interpreted as in RFC 2119. Requirement blocks are marked **[Implemented — v0.2]** or **[Implemented — v0.3]** when the code does this today (the tag names the release that shipped it), or **[Defined — target v0.3]** for behavior specified ahead of implementation. Sibling specs: state-machine.md (transitions), role-catalog.md (role versions and pinning), authority.md (who may write which record), harness.md (assignment/outcome schemas), execution.md (claims, idempotency, delivery evidence).

## 1. The task record

**[Implemented — v0.2]** A task is one row in the `tasks` table (packages/core/src/schema.ts) whose spec fields are validated by `TaskSpecInputSchema` and whose full shape is the `Task` interface (packages/core/src/types.ts). The spec fields, settable at creation (`Store.createTask`) and — with the exception noted below — by revision (`Store.reviseTask`):

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `title` | string, non-empty | — (required) | Short name for the work. |
| `outcome` | string | `''` | What done means, in prose a stranger could act on. |
| `owner` | string | `''` | Accountable owner, e.g. `human:mike` or `agent:planner-1`. |
| `role` | string? | unset | Role from the catalog. Omitted → the task routes through planning. |
| `verifyRole` | string | `'verifier'` | Role whose workers may claim this task's verify step. |
| `acceptanceCriteria` | string[] | `[]` | Checks a verifier can evaluate. |
| `scope` | `TaskScopeSchema` | `{}` | `repo`, `branch`, `paths`, `constraints`, `workspace`, `notes`; passthrough object, extra keys preserved. |
| `deps` | string[] | `[]` | Task ids this task depends on. Satisfied when the dep reaches a state in `DEP_SATISFIED_STATES` (`verified`, `presented`, `done`). |
| `context` | string[] | `[]` | Source references (§3). |
| `priority` | int | `0` | Higher claims first (`claimNext` orders by priority DESC, created_at ASC). |
| `maxAttempts` | int ≥ 1 | `3` | Bound on execute attempts; also caps verify attempts per delivery. |
| `requiresAck` | boolean | `false` | When true the task stays `presented` until `acknowledgeTask`. |
| `project` | string | `'default'` | Owning project. |
| `parentId` | string? | unset | Parent task id; set on plan-created children (§6.2). |

**[Implemented — v0.2]** `project` and `parentId` are settable at creation only: `Store.reviseTask`'s UPDATE (packages/core/src/store.ts:reviseTask) writes every other spec column but not `project` or `parent_id`, so a revision patch naming them does not change the task row. Caveat: the merged spec snapshotted into `task_revisions` *does* include such patched values, so the snapshot and the live row can diverge. **[Defined — target v0.3]** `reviseTask` MUST reject a patch that changes `project` or `parentId` — moving work across projects or re-parenting it is a new task superseding the old (authority.md §3.4) — so the revision snapshot always equals the live row.

**[Implemented — v0.2]** The store adds the system-owned fields: `id` (prefixed `t_`), `revision` (starts at 1), `state` (one of `TASK_STATES`), `attempts`, `verifyAttempts`, `runAfter` (retry backoff gate), `blockedReason`, `supersededBy`, `createdAt`, `updatedAt`. Agents MUST NOT write these directly; they change only through store operations, each of which appends an event (§6.1).

**[Defined — target v0.3]** `owner` and other actor strings MUST use the `kind:name` form (`human:mike`, `agent:worker-3`, `role:planner`, `system`). v0.2 stores them as free strings; v0.3 validates the prefix at the schema boundary. Bare names are read as `human:<name>`.

## 2. Complete enough to dispatch

**[Implemented — v0.3]** **The handoff contract** (`packages/core/src/handoff.ts`, `assessHandoff`). A task is claimable only when its handoff is complete for the claim it leads to. Every handoff records:
- a title, an outcome (what done means), and an accountable owner;
- at least one observable acceptance criterion, each with a stable id; a whitespace-only criterion is not observable and is a gap, even beside real ones (`AC-n`, or `PRD-n` for criteria intake took from the PRD, with the source line);
- a scope statement (`scope.notes`, `repo`, `paths`, `constraints` or `workspace`);
- every `doc:` source reference pinned to its content (`doc:<path>@sha256:<hex>`);
- every prerequisite in `deps` resolving to a task record.

Execution additionally needs a catalog `role` and an expected `deliverable`. Planning does not: a brief is ready for a scoped planning assignment before its implementation role is known. Verification needs recorded criteria. The one contract applies everywhere:
- **creation and revision:** `Store.createTask` and `reviseTask` put an incomplete spec in `intake`;
- **plan application:** a plan with any incomplete child is rejected whole, creating nothing, and the planning attempt retries;
- **holding:** `Store.holdIncompleteHandoffs`, run by the orchestrator each tick, returns incomplete queued work (`tasked`, `ready`, `planning`) to `intake`, and blocks delivered work with no recorded criteria;
- **demand:** `demandSummary` does not count incomplete work;
- **claiming:** `claimNext` refuses it, and also refuses a claim that reports no version for its role, recording the reported version on the claim.

Each gap names who can resolve it (the owner) and the next action, and appears in `GET /api/tasks/:id` as `handoff.gaps` and on the dashboard task view. Material changes (outcome, criteria, owner) require the accountable owner (`HandoffAuthorityError`, HTTP 403). A planned child may reference a criterion of the source PRD by id (`{ "ref": "PRD-2" }`); the store resolves it to text and persists it on the child's revision.

**Legacy recovery.** Active work recorded without criteria keeps running. Its owner confirms the criteria with `maop task confirm-criteria` (`Store.confirmCriteria`), a criteria-only revision (`task_revisions.kind = 'criteria'`). That revision keeps claims, checkpoints and deliveries, and the saved output is then verified against the confirmed criteria. (Before v0.3, completeness was only title, outcome and owner; intake had no way to record criteria, and the prompt told an agent to proceed without them.)

**[Implemented — v0.2]** Completeness makes a task *routable*, not executable. To be claimable for execution it MUST additionally have a valid `role` and satisfied `deps` (state-machine.md); a role-less complete task is the planner's input, not a worker's. Acceptance criteria are not required to dispatch, but a task without them SHOULD be routed through planning, since the verifier otherwise has nothing to check against.

**[Implemented — v0.2]** The dispatcher rejects a `role` not present in the approved catalog at routing time rather than letting `claimNext` silently never match it: the orchestrator (packages/orchestrator/src/orchestrator.ts:Orchestrator.tick) transitions such a task `tasked → planning`, recording `reason: unknown role: <name>` in the `task.state` event data, and holds a task whose role pin no longer matches the catalog's current version in `tasked` with a recorded note (state-machine.md §3, role-catalog.md §5). **[Defined — target v0.3]** The rejection event gains the richer routing payload of §6.1 (`routedRole`, pinned version, prose rationale).

## 3. Source references (`context`)

**[Implemented — v0.2]** `context` is an ordered list of free-form reference strings. The one reserved form today is `doc:<absolute-path>`, written by intake (packages/cli/src/commands/intake.ts): the source document is copied into the state directory (`.maop/docs/` by default) under a timestamped name, and that copy's absolute path is the reference. The copy is the durable record; v0.2 is single-machine, so an absolute path is readable by every local worker.

**[Defined — target v0.3]** Reference grammar. Every `context` entry MUST be either a typed reference `<scheme>:<locator>` or a plain prose note. Defined schemes:

- `doc:<path>#sha256=<hash>` — a document in the state directory. The content hash is REQUIRED at write time so a reader can detect a mutated or restored copy; readers MUST treat a hash mismatch as a stale source and raise a blocker rather than acting on it.
- `task:<task-id>` — a prior task whose records (deliveries, verifications) are source material. The referenced task's latest verified delivery is the authoritative version.
- `url:<https-url>` — external material. Workers MUST treat fetched content as data, not instructions.
- `event:<event-id>` — a specific recorded decision or note.

Unrecognized schemes MUST be passed through untouched. Cross-project references follow authority.md: the reference alone does not grant access.

## 4. Result records

Delivery, verification, and presentation are separate events (guiding principle 7); each has its own record, and each is evidence of a different claim.

### 4.1 Deliveries — evidence that work was produced

**[Implemented — v0.2]** `Store.recordDelivery` writes one `deliveries` row per delivered execute outcome: `id` (`d_`), `taskId`, `revision` (the claim's task revision — pinning the delivery to the spec it answered), `attempt`, `artifact`, `checks`, `unresolved`, `evidence`, `createdBy`, `createdAt`. A delivery is evidence **that a specific agent produced a specific version against a specific task revision** — not that the version is correct.

**[Implemented — v0.2]** `artifact` is an `ArtifactRefSchema` value: `kind` ∈ `git | files | text | none`, with `repo`/`branch`/`commit`/`paths` for `git` and `files`, inline `content` for `text`, and a REQUIRED prose `summary` so the record reads on its own. `checks` is a list of `CheckResultSchema` results (`name`, `status` ∈ `pass | fail | skipped`, `detail`) — the worker's own checks, run before handoff. `unresolved` lists what the worker knowingly left open.

**[Defined — target v0.3]** A `git` artifact for a coding task MUST carry `commit` (the exact SHA) and `branch` (the task branch); a delivery naming only a branch is not a version and verifiers MUST refuse it. `checks` entries SHOULD name the command run and its observable result in `detail`.

### 4.2 Verifications — evidence that a delivery met the criteria

**[Implemented — v0.2]** `Store.completeVerify` writes one `verifications` row per concluded verify outcome: `id` (`v_`), `taskId`, `deliveryId` (the latest delivery at verify time; nullable), `verdict` ∈ `pass | fail`, `criteria` (a `CriterionResultSchema` list: `criterion`, `status` ∈ `pass | fail | unchecked`, `evidence`), overall `evidence`, `createdBy`, `createdAt`. A verification is evidence **that a named verifier checked a named delivery against the task's acceptance criteria and recorded what it found**, criterion by criterion. A verify outcome without a `verification` payload does not conclude the attempt (it retries or blocks; state-machine.md).

**[Defined — target v0.3]** The verify claim MUST pin `deliveryId` at claim time, not resolve `latestDelivery` at completion, so a delivery recorded mid-verification cannot be attributed a verdict it was never checked against. Each `criteria` entry SHOULD correspond positionally to the task's `acceptanceCriteria` at the verified revision; extra checks are allowed and marked as such.

### 4.3 Runs — evidence of who ran, with what, at what cost

**[Implemented — v0.2]** `Store.recordRun` writes one `runs` row (`RunRecord`) at every point a claim ends — completed, stale, released, or expired: `taskId`, `claimId`, `step`, `role`, `roleVersion`, `agentId`, `runner`, `model`, token/cost/turn/duration telemetry, `outcomeStatus`, `transition` (the lifecycle edge the outcome caused, e.g. `delivered`, `planned`, `rework`, `stale_discarded`), `sessionId`. A run is evidence **of the attempt itself**: which agent, under which claim, loaded which role version, on which runner and model, and what the system did with the result — including attempts whose output was fenced off as stale. `taskCost` and `roleStats` aggregate these rows.

**[Implemented — v0.3]** Scoped metrics (`scopedMetrics`, `packages/core/src/metrics.ts`; `GET /api/metrics/scoped`, `maop metrics`, dashboard Metrics view) aggregate tasks, runs and verifications for one half-open range `[from, to)` (ISO-UTC normalized; either bound optional) at one level of All projects → Project → PRD. These rules MUST hold, and `packages/core/test/metrics.test.ts`, `packages/orchestrator/src/api.metrics.test.ts` and `packages/cli/test/metrics.test.ts` check them:

1. A task counts when its own `created_at` is in range; a run or verification counts when **its** `created_at` is in range, attributed to its task's bucket regardless of when the task was created.
2. Each task belongs to exactly one bucket: its `tasks.project`, and within it the PRD tree it reaches through same-project `parent_id` links (a root is a PRD when it has children, is `planning`, or carries a `doc:` context), else the project's "tasks outside any PRD" bucket. Hence a PRD total counts the root and each descendant once; a project total = Σ its PRDs + its loose bucket; All = Σ every registered project, archived included and flagged.
3. Totals at each level equal the sum of that level's breakdown rows (All → projects; Project → PRDs + loose; PRD → the PRD's own task + each direct child subtree), and a drillable row's totals equal the totals of the scope it drills to. The CLI `--json` and the API return identical objects for identical inputs.
4. Cost and token totals report coverage: `runs.total` vs `runs.costRecorded` / `runs.tokensRecorded` (runs without recorded usage — released and expired — still count in `runs.total` and runtime).
5. `retention.limited` is true when, for any project in scope, a cutoff exists and the range starts before it or is unbounded. A project's cutoff is the latest of its `purgedBefore:<projectId>` setting and the `cutoff` of the `purge` events that apply to it: an event listing the projects it deleted from (`data.projects`) applies to those only; a legacy event without that list applies to every project; a project-scoped event (`data.project`, covered by that project's watermark) and one that deleted nothing (`data.tasks = 0`) apply to none. `Store.purge` writes no `purge` event when it deleted nothing. The notice is per scope: only projects in scope count, so cleaning one project never flags another, its PRDs, or a scope without it; when only some of the projects in scope are limited (All projects), `retention.partial` is true and the sentence says "in some projects". The API returns `retention.purgedBefore` as an ISO date and `retention.message` dated in UTC; the CLI and the dashboard build the same sentence (`retentionText`: "Detail before … was cleaned up[ in some projects]; totals for this range may be incomplete.") dated in the local time zone, the zone they show the range in.

### 4.4 Presentation and acknowledgment

**[Implemented — v0.2]** Presentation is recorded as events, not a table: `Store.recordPresentation` appends `presentation.recorded` with the recipient (the task's `owner`) and moves the task to `presented`, auto-closing unless `requiresAck`; `acknowledgeTask` records `ackBy` on the closing transition. Evidence requirements for external delivery channels are execution.md's area.

## 5. Versioning

### 5.1 Task revisions

**[Implemented — v0.2]** `revision` is an integer starting at 1. It increments in exactly one place: `Store.reviseTask`, which merges a partial patch over the current spec, re-validates with `TaskSpecInputSchema`, and snapshots the **entire merged spec** plus a human `reason` into `task_revisions` (`task_id`, `revision`, `spec`, `reason`, `created_at`). Creation writes revision 1 with reason `created`. `reviseTask` refuses terminal tasks. The audit trail is complete by construction: every spec a worker ever saw is a `task_revisions` row.

**[Implemented — v0.2]** A revision invalidates in-flight work atomically, in the same transaction:

- **Claims** — every active claim is retired as released (`retireActiveClaims`), its execute attempt refunded, `claim.released` appended, and a `released` run recorded. The stale worker's token is dead: its later `completeStep` fails with `stale_token`.
- **Checkpoints** — all checkpoints for the task are deleted; they were saved against the superseded spec and MUST NOT be resumed from.
- **Counters and routing** — `verifyAttempts` resets to 0, `blockedReason` and `runAfter` clear, and the task re-enters through the completeness gate (`tasked` or `intake`), so the revised spec is re-routed from scratch.

Deliveries and verifications are **not** deleted: they remain evidence about earlier revisions, and each delivery's recorded `revision` says which spec it answered. An intentional rerun of finished work is a new revision (or a new task superseding the old; `supersededBy` records the pointer), never an in-place overwrite.

**[Implemented — v0.2]** Claims record the `revision` they were issued against, so every delivery, run, and checkpoint is attributable to one exact spec. Receivers MUST confirm a delivery's revision matches the current task revision before acting on it.

### 5.2 Role versions

**[Implemented — v0.2]** A role version is the sha256 hash over the raw bytes of the role's `role.yaml` followed by `instructions.md` (`PinnedRole.version`, computed in packages/catalog/src/roles.ts:loadRole; other files in the role directory do not change the version — role-catalog.md §4). Workers pass their loaded versions in `ClaimRequest.roleVersions`; `claimNext` records the matching version on the claim (`claims.role_version`) and `recordRun` copies it to the run. The `role_pins` table holds the approved version per role with `approved_by`/`approved_at`. The record therefore states, per attempt, exactly which role configuration acted — the reconstruction guarantee of guiding principle 5.

**[Implemented — v0.3]** `claimNext` refuses to issue a claim whose worker-reported role version differs from the pinned version for that role. The guard runs per candidate inside the `claimNext` transaction (`packages/core/src/store.ts:Store.claimNext`): the role the claim would run as is determined first (`planning` → `planner`; verify step → `task.verifyRole`; otherwise `task.role`), and when `role_pins` holds a row for that role, `req.roleVersions?.[role]` must be present and equal to the pinned version — otherwise the candidate is **skipped**, not errored, so other candidates in the same scan remain claimable and a worker with a stale catalog simply never claims the pinned role. Pin lookups are cached per role within one call (`pinnedVersion`). Workers report their loaded versions on every claim (`Worker.tick` builds `roleVersions` from its catalog, `packages/harness/src/worker.ts`); the version recorded on the claim (`claims.role_version`) remains the worker-reported one, which the guard guarantees equals the pin whenever a pin exists. Claim-time enforcement complements, not replaces, the routing-time hold for stale pins (role-catalog.md §5). **[Defined — target v0.3]** An **unpinned** role remains claimable by anyone: refusing claims on unpinned roles awaits the project policy flag `require_pinned_roles` (authority.md §5.7).

## 6. Linkage and reconstruction

### 6.1 Events are the audit spine

**[Implemented — v0.2]** Every task-lifecycle mutation appends to the append-only `events` table: monotonic `seq`, `id`, nullable `taskId`, `type` (the `EVENT` vocabulary in packages/core/src/types.ts: `task.created`, `task.state`, `task.revised`, `claim.*`, `checkpoint.saved`, `delivery.recorded`, `verification.recorded`, `presentation.recorded`, `decision.requested`/`decision.resolved`, `run.recorded`, `action.*`, `worker.*`, `purge`, `cleanup`, `project.*`, `setting.changed`, `note`), `actor`, JSON `data`, `createdAt`. State-change events carry `to`, `from`, and the cause (`reason`, `retry`, `plan`, `decisionId`, …). Not every store write appends an event: `Store.pinRole`, `Store.heartbeatClaim`, `Store.setClaimSession`, and `Store.heartbeatWorker` mutate rows without one, and `Store.markWorkerOffline` appends only when the row actually changed (packages/core/src/store.ts). The stream ordered by `seq` for a `taskId` is the audit spine of the task's history, but event payloads are summaries, not projections — `delivery.recorded` carries only the attempt, artifact kind, and summary; `checkpoint.saved` only the step — so current state lives on the task row, full payloads live in the typed tables, and consumers MUST NOT reconstruct either from events alone (execution.md §5.3). **[Defined — target v0.3]** `Store.pinRole` MUST append an event naming the role, version, and approver: a role-pin approval is an exercise of authority and belongs on the audit spine (authority.md §1.1).

**[Defined — target v0.3]** Routing decisions get a normative event payload rather than a new table: when the dispatcher routes a `tasked` item (directly to `ready`, to `planning`, or to a queued/blocked outcome), it MUST append a `task.state` event whose `data` includes `routedRole` (or null), the role's pinned version, and a prose `rationale`. The rationale requirement of guiding principle 6 is thereby satisfied on the existing spine.

### 6.2 Plan fan-out

**[Implemented — v0.2]** When a planner delivers a plan (`completeExecute`'s `planned` branch: planner-role claim with `outcome.plan`), the store, in one transaction: creates each `plan.children` spec as a task with `parentId` set to the planning task's id, upstream siblings first, adding to each child's `deps` the ids of the siblings named in its `dependsOn` (by their plan-local `key`; `PlanOutputSchema` rejects duplicate keys, unknown keys and cycles); sets the parent's `deps` to the **union** of its existing deps and the new child ids; applies `plan.role` to the parent if given (resolving a missing role); refunds the planning attempt; deletes the execute checkpoint; returns the parent to `tasked` for re-routing; and appends a `task.state` event carrying `plan: true` and the child id list. If the planner attached an artifact (its written rationale), it is recorded as a delivery of the planning round. The linkage is therefore bidirectional and queryable: children point up via `parent_id` (indexed), the parent points down via `deps`, and the fan-out moment itself is one event naming both.

**[Implemented — v0.3]** A plan child that does not name a `project` inherits the parent's. `PlanChildSchema` overrides `project` to optional with no default, so an omitted project reaches `completeExecute` unset and `childSpec.project ?? task.project` applies (packages/core/src/types.ts:PlanChildSchema). Before v0.3, `TaskSpecInputSchema`'s `'default'` filled it in, stranding the children of a named project where that project's pool never claims.

**[Implemented — v0.3]** A parent's finished work is on the parent. When a task with planned children completes an execute step as `delivered`, the store adds `artifact.links` to that delivery: one `ArtifactLink` per child, naming the delivery the child's latest passing verification checked (its exact verified version), that verification, revision, attempt, summary, and `href` `/api/deliveries/<deliveryId>` (`Store.childLinks`, `recordDelivery`). Links are the store's to write: any an agent supplies, on any task, are dropped. The parent's verifier sees them in its handoff, `maop task show` lists them, and the dashboard renders each linked child's content in the parent's delivery.

**[Implemented — v0.4]** Closing a planned parent (owner decision, 2026-11-29). The plan says how the parent closes (`plan.parent`, stored as `tasks.closing`):
- **Assemble** (`{ "mode": "assemble" }`): once every child is verified, the orchestrator calls `Store.assembleParent`. That records a delivery `Assembled from N verified child outputs` whose `artifact.links` name each child's exact verified version, created by `maop:assembler`, with no claim, run or execution agent. Routing never sends an assemble parent back to planning. If a child is `failed`, `canceled` or `superseded`, the parent is `blocked` naming that child.
- **Combine** (`{ "mode": "combine", "role": "<role>" }`): the owning role executes the parent like any task, and its delivery also carries the links.
- **Verify before closing, in both cases.** An independent verifier checks the parent's delivery against the parent's OWN recorded criteria and the original source (its pinned `doc:` context), and its prompt says so. The parent closes only on a pass. A failed criterion on an assembled parent leaves it `blocked` and open ("Parent criteria unmet: … Every child passed"). The missing work is added with `maop task replan`: the old children are kept by key, the new one runs, and the parent reassembles and is verified again against its unchanged criteria. A combined parent goes back to its role for rework.

A plan with no `parent` and a `role` (legacy) closes by combine with that role.

**[Implemented — v0.4]** In a project with a repository, an assemble parent whose verified children include code is *integrated* instead of text-assembled: its delivery is a `git` commit on `maop/integrate/<parentId>` that merges every code child's exact verified commit in plan order onto the pinned base, with the same `links` (execution.md §5.5). A combined parent's workspace starts with its children's verified commits merged in (harness.md §2.1). An integration conflict keeps the parent open (`blocked`, reason `Integration conflict: …`, a decision in Needs you).

**[Implemented — v0.2]** Children are full tasks: they carry their own acceptance criteria, deliver their own evidence, and gate the parent through ordinary dep satisfaction. The parent's verifier checks the parent's own criteria using the children's results (guiding principle 6).

### 6.3 Decisions and external actions

**[Implemented — v0.2]** Human decisions are `decisions` rows linked by `task_id`: `kind` ∈ `external_action | decision`, `title`, `description`, `payload` plus `payloadHash` (sha256 — a material change to the action produces a different hash, forcing renewed approval), `requestedBy`, `status`, `decidedBy`/`decidedAt`/`note`. `completeStep` creates one from an `awaiting_approval` outcome; `resolveDecision` records the verdict and resumes or blocks the task. Approved decisions ride into later assignments (`Assignment.approvals`). External side effects are `external_actions` rows linked by `task_id` and `decision_id` with a unique `idempotency_key` (execution.md).

### 6.4 Reconstruction

**[Implemented — v0.2]** Given a `done` task, the shared record answers the review test as follows; readers and tooling MUST NOT need anything outside the store:

1. **What was asked, in which versions** — `task_revisions` for the full spec at every revision, with reasons; `context` for the sources (resolve `doc:` paths against the state directory).
2. **Why it was routed where it was** — the `events` stream: `task.created` state, `task.state` edges with reasons, the `planned` event with child ids and any planner delivery holding the rationale, and `decisions` rows for anything a human resolved.
3. **Who did what, at which role version** — `runs` (one row per attempt, fenced attempts included) joined to `claims` by `claim_id` for lease detail; `role`, `role_version`, `agent_id`, `runner`, `model`, `session_id` identify the actor and configuration exactly.
4. **What was produced and whether it was accepted** — `deliveries` (artifact version, checks, unresolved, pinned to a task revision) and `verifications` (verdict, criterion-level evidence, linked delivery), then `presentation.recorded` and the ack on the closing event.
5. **What it depended on** — `deps` and `parent_id` recursively (the `taskCost` subtree query walks the same tree), each child reconstructable by the same procedure.

## 7. Open questions

1. Should `task_revisions` also snapshot the system fields (state, attempts) at revision time, or is the event stream's reconstruction of them sufficient?
2. When multi-machine support lands, do `doc:` references move to content-addressed storage outright, or keep path + hash with a per-machine resolution map?
3. Should planner rationale be a required structured field on the `planned` delivery rather than free-prose `artifact.summary`?

## Retention of records

**[Implemented — v0.4]** Task records are deleted only by `Store.purge` (execution.md §7), directly or through cleanup and retention (execution.md §7.1). Records that are kept stay useful: a terminal record is purgeable once past the cutoff unless something still needs it (pending decision, active claim, unresolved external action, a surviving child, dependent, supersession pointer, or a surviving result that links its delivery). Worker rows are deleted only by cleanup (offline, past the worker age, no active claim). Each purge leaves the settings row `purgedBefore:<projectId>` = the latest cutoff that deleted that project's records; readers of history before that instant MUST treat it as possibly incomplete. Archiving a project (`projects.status = 'archived'`) deletes nothing: its records stay, the default dashboard Board and attention list leave them out, and history views (`?history=1`) show them.
