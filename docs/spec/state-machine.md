# State Machine

This document is the authoritative task lifecycle for MAOP: every state, every legal transition, its trigger, actor, and guards. It makes guiding principles 2, 6, 7, 8, 10, and 11 (docs/guiding-principles.md) precise against the v0.2 implementation in `packages/core/src/store.ts` and `packages/orchestrator/src/orchestrator.ts`. The key words MUST, SHOULD, and MAY are to be interpreted as in RFC 2119. Record shapes are specified in task-records.md; claim mechanics, expiry, and idempotency in execution.md; the worker contract in harness.md; role resolution in role-catalog.md; who may act in authority.md.

## 1. States

**[Implemented — v0.2]** The state set is `TASK_STATES` in `packages/core/src/types.ts:TASK_STATES`. No other state value is legal; `TaskStateSchema` rejects anything else.

| State | Meaning |
| --- | --- |
| `intake` | Spec incomplete (missing title, outcome, or owner) or deliberately held; not dispatchable. |
| `tasked` | Complete spec, awaiting routing by the orchestrator. |
| `planning` | Routed to the planner role (`types.ts:PLANNER_ROLE`, the literal `'planner'`) for decomposition or role selection. |
| `ready` | Dispatchable: valid role, waiting for a worker claim. |
| `executing` | A worker holds an active execute claim. |
| `delivered` | Artifact and checks recorded; awaiting verification. |
| `verifying` | A worker holds an active verify claim. |
| `verified` | Criterion-level verification passed. |
| `presented` | Delivered to the recipient; awaiting acknowledgment if `requiresAck`. |
| `done` | Terminal: closed. |
| `blocked` | Needs something; `Task.blockedReason` records what. |
| `awaiting_approval` | Paused on a pending human `Decision`. |
| `failed` | Terminal, with recorded reason in `blockedReason`. |
| `canceled` | Terminal. |
| `superseded` | Terminal, replaced by the task in `Task.supersededBy`. |

**[Implemented — v0.2]** Derived sets, also in `types.ts`:

- `TERMINAL_STATES` = `done`, `failed`, `canceled`, `superseded`. A terminal task MUST NOT transition again: `reviseTask` refuses terminal tasks, and `cancelTask`/`supersedeTask` guard on `TASK_LIVE_STATES` (`store.ts:TASK_LIVE_STATES`, the eleven non-terminal states). The one exception is #12i: a `done` child whose verified work conflicts in its parent's integration may be superseded by its rework replacement (`done → superseded`, both terminal; its records are untouched).
- `DEP_SATISFIED_STATES` = `verified`, `presented`, `done`. A dependency counts as met only in these states (`store.ts:depsSatisfied`). A missing dep task counts as unmet.
- Purgeable states (`store.ts:PURGEABLE_STATES`) = `done`, `canceled`, `superseded`, `failed`; the purge default (`store.ts:PURGE_DEFAULT_STATES`) omits `failed`, so purging failures MUST be an explicit operator choice. Retention rules and purge guards are specified in execution.md.

Steps are `execute`, `verify`, `present` (`types.ts:STEPS`). Only `execute` and `verify` are claimed; presentation is recorded directly (§7).

## 2. Transition table

**[Implemented — v0.2]** Every legal transition. Actor legend: **O** = orchestrator `tick()`, **W** = worker via a fenced `Store` write (`completeStep`, `releaseClaim`, `saveCheckpoint`), **H** = human (CLI/API/dashboard acting on the store), **S** = store-internal consequence of another actor's call. Guards are cumulative. Events are from `types.ts:EVENT`; every transition in this table also appends `task.state` unless noted.

| # | From | To | Trigger (code) | Actor | Guards | Extra events |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | — | `intake` | `createTask` | H | Spec incomplete (blank title, outcome, or owner) **or** `opts.hold` set (intake parking) | `task.created` only |
| 2 | — | `tasked` | `createTask` | H | Title, outcome, and owner all non-blank; no hold | `task.created` only |
| 3 | `intake` | `tasked` | `reviseTask` | H | Merged spec passes the completeness gate; the task is not a draft (`Store.isDraft`: created with `opts.hold` and never released) unless the revision is the release (`opts.release`, only `intake.ts:releaseDraft`) — a revised draft stays in `intake` | `task.revised` only |
| 4 | any non-terminal | `tasked` | `reviseTask` | H | Merged spec complete; retires active claims, deletes checkpoints, resets `verifyAttempts`, bumps `revision` | `task.revised`, `claim.released`×n, `run.recorded`×n — no `task.state` |
| 5 | any non-terminal | `intake` | `reviseTask` | H | Merged spec incomplete (same retirement side effects as #4) | as #4 (no `task.state`) |
| 6 | `tasked` | `ready` | `tick()` routing | O | Role set and found in catalog; deps satisfied; no pin mismatch (§3) | `note` (capability blocker) when no online worker has the role |
| 7 | `tasked` | `planning` | `tick()` routing | O | Role missing, or role name not in catalog (`data.reason` = `missing role` / `unknown role: <name>`) | — |
| 8 | `ready` | `executing` | `claimNext` | W | Eligibility conditions of §4 | `claim.created` |
| 9 | `planning` | `executing` | `claimNext` | W | Worker offers `planner`; `runAfter` passed; deps NOT required (§4) | `claim.created` |
| 10 | `delivered` | `verifying` | `claimNext` | W | Worker offers the task's `verifyRole`; `runAfter` passed; eligibility guards of §4 (incl. no self-verification unless waived) | `claim.created` (carries `selfVerifyWaived: true` on a waived claim) |
| 11 | `executing` | `delivered` | `completeStep` → `completeExecute`, status `delivered` | W | Fencing (§5); non-planner path; resets `verifyAttempts` to 0, deletes execute checkpoint | `delivery.recorded`, `run.recorded` |
| 12 | `executing` | `tasked` | `completeExecute`, status `delivered` with `plan` | W | Claim role is `planner` and outcome carries `PlanOutputSchema`; children created, parent deps extended, execute attempt refunded (§6) | `task.created`×child, `delivery.recorded` (only if artifact present), `run.recorded`; state event carries `plan: true, children` |
| 12a | `tasked` | `delivered` | `Store.assembleParent` (orchestrator, closing `assemble`) | O | Every child verified; no claim or run | `delivery.recorded` (`assembled: true`, by `maop:assembler`) |
| 12b | `tasked` | `blocked` | orchestrator, closing `assemble` | O | A child is `failed`, `canceled` or `superseded` | — |
| 12c | `executing` | `blocked` | `completeExecute`, planning stop (`applyPlan`) | W | A planning limit or no-progress rule (task-records.md §6.2) | `run.recorded`; a `plans` row with status `stopped` |
| 12d | `tasked`/`ready`/`blocked`/`delivered`/`awaiting_approval`/`intake` | `planning` | `Store.requestReplan` (`maop task replan`) | H | The task has been planned before; its children are kept | — |
| 12e | `verifying` | `blocked` | `completeVerify`, verdict `fail` on an assemble parent | W | Parent criteria unmet while every child passed | `verification.recorded`, `run.recorded` |
| 12f | `tasked` | `delivered` | `GitDeliveries.recordIntegration` (delivery loop, actor `maop:integrator`) | O | Closing `assemble` in a repository project, every child verified, at least one child's verified delivery is `git`; the integration key still matches (fenced, execution.md §5.5) | `delivery.recorded` (`assembled: true, integrated: true`, by `maop:assembler`), `integration.recorded`; state event carries `assembled: true, integrated: true` |
| 12g | `tasked` | `blocked` | `GitDeliveries.recordIntegrationConflict` (delivery loop, actor `maop:integrator`) | O | As #12f, but merging the children's verified commits conflicts; `blockedReason` starts `Integration conflict:` | `integration.conflict`, `decision.requested`; state event carries `reason: integration_conflict` |
| 12h | `blocked` | `tasked` | `GitDeliveries.reconcileConflicts` (delivery loop, actor `maop:integrator`) | O | `blockedReason` starts `Integration conflict:` and the task's latest integration-conflict decision is `approved` | state event carries `reason: integration_retry`, `decisionId` |
| 12i | `verified`/`presented`/`done` | `superseded` | `GitDeliveries.reworkConflictChild` (`maop task rework`) | H | The task is one of the conflicting children named by its parent's integration conflict; the actor is the parent's owner; a replacement task with the same spec (deps + the other conflicting children) is created in the same transaction and `supersededBy` points at it | `task.created` (replacement, `reworkOf`), `note`; state event carries `reason: conflict_rework`, `byTaskId` |
| 12j | `blocked` | `tasked` | `GitDeliveries.reworkConflictChild` | H | Same transaction as #12i: the parent's dep on the old child now names the replacement; a pending conflict decision is withdrawn | `decision.resolved` (denied, `withdrawn: …`); state event carries `reason: conflict_rework` |
| 13 | `executing` | `blocked` | `completeExecute`, status `blocked` | W | `blockedReason` ← `blocker.reason ?? notes ?? 'blocked'` | `run.recorded` |
| 14 | `executing` | `awaiting_approval` | `completeExecute`, status `awaiting_approval` | W | A pending `Decision` is created from `outcome.approval` (or a default) | `decision.requested`, `run.recorded` |
| 15 | `executing` | `planning` | `completeExecute`, status `scope_mismatch` | W | Execute attempt refunded; original spec preserved | `run.recorded`; state event carries `reason: scope_mismatch` |
| 16 | `executing` | `ready` \| `planning` | `completeExecute`, status `failed`, attempts left | W | `claim.attempt < maxAttempts`; destination per `executeRequeueState` (§6); `runAfter` ← backoff | `run.recorded` (transition `retry`) |
| 17 | `executing` | `failed` | `completeExecute`, status `failed`, final | W | `claim.attempt >= maxAttempts` | `run.recorded` |
| 18 | `executing` | `ready` \| `planning` | `releaseClaim` (execute) | W | Voluntary release; attempt refunded; no backoff | `claim.released`, `run.recorded` — no `task.state` |
| 19 | `executing` | `ready` \| `planning` | `reapExpiredClaims` / stale `completeStep` | O/S | Lease expired, attempts left; `runAfter` ← backoff | `claim.expired`, `run.recorded` |
| 20 | `executing` | `failed` | `reapExpiredClaims` / stale `completeStep` | O/S | Lease expired on final attempt (`blockedReason` = `lease expired on final attempt N`) | `claim.expired`, `run.recorded` |
| 21 | `verifying` | `verified` | `completeVerify`, verdict `pass` | W | Status `delivered` with `VerificationSchema`; verify checkpoint deleted | `verification.recorded`, `run.recorded` |
| 22 | `verifying` | `ready` | `completeVerify`, verdict `fail`, attempts left | W | `task.attempts < maxAttempts`; `runAfter` ← backoff (transition `rework`) | `verification.recorded`, `run.recorded` |
| 23 | `verifying` | `failed` | `completeVerify`, verdict `fail`, final | W | `task.attempts >= maxAttempts` (`verification_failed_final`) | `verification.recorded`, `run.recorded` |
| 24 | `verifying` | `blocked` | `completeVerify`, status `blocked` | W | `blockedReason` ← `blocker.reason ?? 'verification blocked'` | `run.recorded` |
| 25 | `verifying` | `delivered` | `completeVerify`, inconclusive, attempts left | W | Status not `delivered`-with-verification and not `blocked`; `verifyAttempts < maxAttempts`; backoff (transition `verify_retry`) | `run.recorded` |
| 26 | `verifying` | `blocked` | `completeVerify`, inconclusive, final | W | `verifyAttempts >= maxAttempts` (`verify_blocked`) | `run.recorded` |
| 27 | `verifying` | `delivered` | `releaseClaim` (verify) | W | Voluntary release; verify attempt refunded | `claim.released`, `run.recorded` — no `task.state` |
| 28 | `verifying` | `delivered` | `reapExpiredClaims` / stale `completeStep` | O/S | Lease expired, `claim.attempt < maxAttempts`; backoff | `claim.expired`, `run.recorded` |
| 29 | `verifying` | `blocked` | `reapExpiredClaims` / stale `completeStep` | O/S | Lease expired, final attempt (`verify_incomplete_final`) | `claim.expired`, `run.recorded` |
| 30 | `verified` | `presented` | `recordPresentation` (called by `tick()`, or directly) | O/H | Task is `verified` | `presentation.recorded` |
| 31 | `presented` | `done` | `recordPresentation` auto-close | S | `requiresAck` is false (same transaction as #30; `autoAck: true`) | — |
| 32 | `presented` | `done` | `acknowledgeTask` | H | Task is `presented` | state event carries `ackBy` |
| 33 | `awaiting_approval` | `ready` \| `planning` | `resolveDecision`, `approved` | H | Decision was `pending` and names this task; `ready` if the task has a role, else `planning` | `decision.resolved` |
| 34 | `awaiting_approval` | `blocked` | `resolveDecision`, `denied` | H | `blockedReason` = `denied: <note or title>` | `decision.resolved` |
| 35 | any live state | `canceled` | `cancelTask` | H | State in `TASK_LIVE_STATES`; active claims retired, execute attempts refunded (`retireActiveClaims` refunds only execute claims — a retired verify claim's `verifyAttempts` is not refunded, unlike `releaseClaim`) | `claim.released`×n, `run.recorded`×n |
| 36 | any live state | `superseded` | `supersedeTask` | H | As #35; sets `supersededBy` ← replacing task id in the same transaction | as #35 |

Transitions #35–#36 and #4–#5 are the only ones that retire claims out from under a live worker; the worker's next fenced write then fails per §5. No other transitions exist: `transition()` (`store.ts:transition`) is guarded (`WHERE state IN (from)`), so a concurrent state change makes the late call a no-op rather than an overwrite.

## 3. Intake and routing

**[Implemented — v0.2]** The completeness gate is identical at creation and revision (`store.ts:createTask`, `store.ts:reviseTask`): a task is dispatchable only when `title`, `outcome`, and `owner` are all non-blank after trimming. An incomplete spec lands in `intake`; `createTask` with `opts.hold` parks even a complete spec in `intake` (the CLI's no-dispatch path). A task MUST NOT leave `intake` except through `reviseTask`: the orchestrator's pass b only appends a one-time `note` event naming the missing fields. A draft (parked with `opts.hold` and not released since; `Store.isDraft` reads it from the `task.created` event's `hold` and the revisions' recorded states) MUST NOT leave `intake` except through its release (projects.md §3), however complete a revision makes it: revising it keeps it parked, so dispatch always goes through the release target, base pinning and the archived / missing-repository checks. A task in `intake` that is not a draft (an incomplete handoff, or one held later by `holdIncompleteHandoffs`) leaves it as soon as a revision completes it. A revision whose `scope` names no repository keeps the project's repository (`scope.repo`, as `createTask` fills it).

**[Implemented — v0.2]** Routing (`orchestrator.ts:tick` pass c) examines every `tasked` task each tick and MUST apply these rows in order:

| Finding | Action |
| --- | --- |
| Role set, found in catalog, deps unmet | No transition; the task waits in `tasked`. Deps gate only this path. |
| Role set, found in catalog, a pin exists (`store.ts:getRolePin`) whose version differs from the catalog's current content-hash version | **Held in `tasked`.** A one-time `note` explains the pin mismatch and the re-approval command (`orchestrator.ts:notePinMismatch`). An unpinned role is unrestricted (role-catalog.md). |
| Role set, found in catalog, deps met, pin absent or matching | `tasked → ready`, state event carrying `role` and `roleVersion`. If no online worker offers the role, a one-time capability-blocker `note` is appended and the task **stays queued in `ready`** (`orchestrator.ts:noteCapabilityBlocker`) — availability never changes state. |
| Role missing, or role name unknown to the catalog | `tasked → planning` with the reason recorded in the state event. |

The one-time notes are advisory de-duplication in orchestrator memory; after a restart the worst case is a repeated `note` event, never a wrong transition.

## 4. Eligibility (claiming)

**[Implemented — v0.2]** `store.ts:claimNext` is the only way work starts. In one `BEGIN IMMEDIATE` transaction it selects candidates, moves the task, and inserts the claim. A task is eligible for a worker offering role set R when all of the following hold:

1. **State/role match:** `ready` with `task.role ∈ R` (execute); `planning` when `planner ∈ R` (execute, role forced to `planner`); or `delivered` with `task.verifyRole ∈ R` (verify).
2. **Backoff:** `runAfter` is null or has passed.
3. **Dependencies:** satisfied per `depsSatisfied` — but only for `ready` execute claims. Planning claims are exempt by design: the planner can plan while deps run. Verify claims are never dep-gated (the delivery already exists).
4. **Ordering:** candidates are scanned by `priority DESC, created_at ASC`; the first claimable one wins. Optional `project` and `taskId` filters narrow the scan.
5. **Single claim:** the partial unique index `idx_claims_active` (`packages/core/src/schema.ts`, `ON claims(task_id, step) WHERE status = 'active'`) makes a second active claim on the same task+step impossible, concurrently or otherwise.

**[Implemented — v0.3]** Three further guards run in the same transaction. **Project membership** (authority.md §3.3) is checked once per request before the candidate scan: a worker registered with projects (`workers.meta.projects`, set by `Store.upsertWorker`) is refused outright when its request names a project outside that set, and a request with no project is scoped to the registered project(s), never to all projects; an `agentId` with no `workers` row (tests, trusted CLI code) is unrestricted, and an explicitly targeted request (`taskId`) is not narrowed. Then, per candidate, in order: the **pin guard** (task-records.md §5.2) skips a candidate whose claim role is pinned unless the request's `roleVersions[role]` equals the pin, and the **self-verify guard** (authority.md §4.3) skips a `verify` candidate whose latest delivery was created by the requesting `agentId`, unless `ClaimRequest.allowSelfVerify` waives it — a waived grant records `selfVerifyWaived: true` on the `claim.created` event. Both per-candidate guards skip rather than error, so later candidates in the scan remain claimable.

Claiming moves the task (`ready`/`planning → executing`, `delivered → verifying`), increments the relevant counter (`attempts` for execute, `verifyAttempts` for verify — separate budgets so a looping verifier cannot burn execute retries), and returns an `Assignment` carrying the claim token, lease expiry, any checkpoint for that step, and the task's approved decisions. Lease and heartbeat mechanics are specified in execution.md; the assignment shape in harness.md.

## 5. Fencing

**[Implemented — v0.2]** Every lifecycle-advancing write (`completeStep`, `saveCheckpoint`, `releaseClaim`, `heartbeatClaim`) is fenced by the claim token (principle 8). `completeStep` rejects, in order:

- `invalid_outcome` — the body fails `WorkerOutcomeSchema`; nothing is written.
- `stale_token` — no active claim carries the token (completed, released, expired, or retired by revise/cancel/supersede).
- `lease_expired` — the claim is active but past `expiresAt`. The store itself expires it and requeues the task via `expireClaimAndRequeue` (rows #19–#20, #28–#29), because the reaper only scans active claims; the late outcome is discarded and recorded as a `stale` run.
- `bad_state` — the task is missing or no longer in the step's expected state (`executing`/`verifying`). The claim is released so the unique index cannot block future claims.

A rejected write MUST NOT change the task spec, deliveries, or verifications. Every claim end — completed, released, expired, or stale — records exactly one `runs` row (`store.ts:recordRun`, event `run.recorded`).

## 6. Planning, fan-out, and scope mismatch

**[Implemented — v0.2]** A planning round is an execute claim by the `planner` role on a `planning` task. When its outcome is `delivered` with a `plan` (`types.ts:PlanOutputSchema`), `completeExecute`:

1. Creates each `plan.children` spec as a task with `parentId` set and the parent's project defaulted — each child enters the lifecycle at #1/#2 independently, with its own criteria and evidence.
2. Appends the child ids to the parent's `deps` (deduplicated), so the parent cannot re-enter execution until the children reach a `DEP_SATISFIED_STATES` state.
3. Sets the parent's role to `plan.role ?? existing ?? null` and returns the parent to `tasked`, where §3 routing re-runs — a plan that only resolved the role sends the task straight toward `ready`.
4. **Refunds the execute attempt** (`attempts ← claim.attempt − 1`): planning rounds MUST NOT consume the execution retry budget. The same refund applies to `scope_mismatch` (#15) and voluntary release (#18).
5. Deletes the execute checkpoint: it describes work under the pre-plan shape.

A worker that finds the work outside its role returns `scope_mismatch`: the task goes to `planning` with the attempt refunded and the original spec untouched (principle 6 — preserve the assignment, route the affected work). A planner that fails outright follows the ordinary retry path, but requeues to `planning`, not `ready`: `store.ts:executeRequeueState` sends any task whose claim role was `planner`, or which has no role, back to `planning`, because a role-less task in `ready` would be unclaimable forever.

## 7. Verification, delivery, presentation

**[Implemented — v0.2]** Verification outcomes split three ways (rows #21–#26): a recorded **verdict** (pass → `verified`; fail → rework to `ready`, or `failed` when the execute budget is spent), a **blocker**, or an **inconclusive run** (the verifier itself errored), which retries against `verifyAttempts` with backoff and ends in `blocked` — not `failed` — because an unverifiable delivery is a question for a human, not a defect verdict. Each new delivery resets `verifyAttempts` to 0 (row #11): redelivered work gets a fresh verification budget. Rework (#22) re-executes under the same revision; the next delivery supersedes the last as the verification target (`store.ts:latestDelivery`).

**[Implemented — v0.2]** Presentation is its own recorded event (principle 7): `tick()` pass e calls `recordPresentation` on every `verified` task, which also auto-closes to `done` in the same transaction unless `requiresAck` is set; an acked task closes via `acknowledgeTask` (#32). Delivery/acknowledgment evidence requirements are specified in execution.md.

## 8. Blockers, approvals, escalation

**[Implemented — v0.2]** `blocked` records why (`blockedReason`, plus the structured `Blocker` in the state event: `needs`, `ownerHint`, `revisitAt`). Entry points: worker blocked outcomes (#13, #24), exhausted verification budgets (#26, #29), denied decisions (#34), and the parent-level stops (#12b, #12c, #12e, #12g). The exits from `blocked` are `reviseTask` (which re-routes through the completeness gate), `requestReplan` (#12d), cancel/supersede, and — for an integration conflict only — the owner's approval of the conflict decision, which sends the parent back to `tasked` to integrate again (#12h, reason `integration_retry`), or the rework of a conflicting child (#12j, reason `conflict_rework`). `awaiting_approval` pairs with exactly one new pending `Decision` (#14); the decision inbox is `listDecisions({ status: 'pending' })`, surfaced by the API and dashboard. `resolveDecision` resumes an approved task to `ready` (or `planning` when role-less) and sends a denied one to `blocked`; approved decisions ride along on every later `Assignment.approvals` so the resumed worker can see what was authorized. A decision resolved after the task moved on (revised, canceled) records `decision.resolved` but changes no state.

**[Defined — target v0.3]** The orchestrator MUST add a blocked-revisit pass (the reserved pass g in `tick()`): a `blocked` task whose `Blocker.revisitAt` has passed is returned to `tasked` for re-routing, with a state event carrying `reason: revisit`. A blocked task with no `revisitAt` MUST instead escalate once by creating a pending `Decision` (kind `decision`, requested by `orchestrator`) addressed to the task owner after a project-configured `escalateAfter` interval, moving the task to `awaiting_approval`. Because `resolveDecision` today sends every denied task to `blocked` (#34) — which for an escalation decision would loop blocked → escalate → denied → blocked — `resolveDecision` MUST branch on the decision's origin: an escalation decision (requested by `orchestrator`, its origin recorded in the decision payload) re-routes the task through `tasked` on approval and transitions it to `failed` with `blockedReason` `denied: <note or title>` on denial; an ordinary worker-requested decision keeps #33/#34 semantics unchanged. Escalation MUST be recorded at most once per blocked episode (keyed on the `task.state` event seq that entered `blocked`), so restarts cannot double-file decisions.

## 9. Terminal outcomes

**[Implemented — v0.2]**

- `done` — reached only through `presented` (#31, #32).
- `failed` — exhausted execute attempts (#17, #20) or a final failing verdict (#23), reason in `blockedReason`. A failed task is not revivable in place; `reviseTask` refuses terminal states, so recovery is a new task (optionally superseding this one).
- `canceled` — `cancelTask` from any live state; reason recorded.
- `superseded` — `supersedeTask` sets `supersededBy` to the replacing task, forming a follow-the-pointer chain across repeated replacements. Purge refuses to delete a replacement while a surviving task's `supersededBy` points at it, so the chain never dangles (`store.ts:purge`).

Cancel and supersede retire active claims atomically with the transition, so a terminal task can never hold an active claim; the stale worker's next write fails per §5, and it MUST stop starting new actions (harness.md). All four states are purgeable per `PURGEABLE_STATES`; defaults and guards (pending decisions, active claims, unresolved external actions, live children/dependents) are specified in execution.md. Reconciliation of external actions already in flight when a task is canceled or superseded is specified in execution.md.

## Open questions

1. Should a `blocked` task with `ownerHint` naming a role (not a human) re-route to that role automatically at revisit, or always go through `tasked` routing?
2. Should `presented` tasks with `requiresAck` time out into escalation (#8's mechanism) or wait indefinitely?
