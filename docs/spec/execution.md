# Execution and Delivery

This document is the normative contract for how MAOP executes claimed work and proves it was delivered: claim leases and recovery, attempt accounting, idempotency and fencing, external action reconciliation, evidence of delivery and verification, presentation and acknowledgment, and the retention (purge) contract. The key words MUST, SHOULD, and MAY are to be interpreted as in RFC 2119. Requirement blocks are marked **[Implemented — v0.2]** or **[Implemented — v0.3]** when the shipped code enforces them today (the tag names the release that shipped it), or **[Defined — target v0.3]** when they specify behavior ahead of implementation. Record shapes are specified in task-records.md, the full state graph in state-machine.md, role pinning in role-catalog.md, authority boundaries in authority.md, and the worker runtime contract in harness.md.

## 1. Claim leases

### 1.1 Lease duration source

**[Implemented — v0.2]** Every claim carries an expiry. The lease duration comes, in order of precedence, from the claimer's request (`packages/core/src/store.ts:ClaimRequest.leaseMs`), else the store default `DEFAULT_LEASE_MS` (5 minutes). The worker harness passes its configured lease (`packages/harness/src/worker.ts:WorkerOptions.leaseMs`, defaulting to `packages/core/src/config.ts:MaopConfigSchema.leaseMs`, itself 5 minutes), so one `maop.config.json` value governs both sides. `claimNext` stamps `expires_at = now + leaseMs` on the new claim row.

### 1.2 Heartbeat extension semantics

**[Implemented — v0.2]** A worker holding a claim MUST renew it before expiry via `packages/core/src/store.ts:heartbeatClaim`, which extends `expires_at` by a full lease — but only while the claim is still `active` **and** not yet expired. An expired or non-active claim can never be revived: `heartbeatClaim` returns `false`, and the worker MUST treat that as "a replacement may already be working" and abort its run immediately. The harness heartbeats on an interval of `max(1s, leaseMs/3)` (`packages/harness/src/worker.ts:Worker.tick`), started **before** workspace preparation so a slow clone cannot let the lease lapse, and aborts the runner via `AbortController` on a definitive lease loss. A transient store error (e.g. `SQLITE_BUSY`) during a heartbeat MUST NOT abort the run; only a definitive "claim not active" answer does.

### 1.3 Reaper behavior and requeue-with-checkpoint

**[Implemented — v0.2]** The orchestrator's watcher pass calls `packages/core/src/store.ts:reapExpiredClaims` as step (a) of every tick (`packages/orchestrator/src/orchestrator.ts:Orchestrator.tick`). For each `active` claim with `expires_at <= now`, the shared helper `expireClaimAndRequeue`:

- marks the claim `expired` and appends a `claim.expired` event;
- for an `execute` claim on an `executing` task: requeues the task to `ready` (or `planning` for planner/role-less tasks, per `executeRequeueState`) with an exponential-backoff `run_after`, unless `claim.attempt >= max_attempts`, in which case the task goes `failed` with reason `lease expired on final attempt N`;
- for a `verify` claim on a `verifying` task: requeues to `delivered` with backoff, or on the final attempt goes `blocked` ("verification could not complete") so a human decides — a dead verifier MUST NOT fail the work it never judged;
- the **caller** then records the run row — the helper itself writes none: `reapExpiredClaims` records `outcome_status = 'expired'` (transition `lease_expired`) after the helper returns, while `completeStep`'s fencing path, invoking the same helper, records `outcome_status = 'stale'` (transition `stale_discarded`) (§5.4).

This recovery path is also how a crashed pool-managed worker's work survives: the pool only replaces the *process* and never touches claims — the reaper requeues whatever the dead worker held, checkpoint intact (pool.md §5).

Checkpoints are deliberately **not** touched by expiry: `saveCheckpoint` upserts into the `checkpoints` table keyed `(task_id, step)`, and the next claimant receives the saved checkpoint in its `Assignment` (`claimNext` returns `getCheckpoint(taskId, step)`). Checkpoints are deleted only when they can no longer be trusted or needed: on task revision (`reviseTask` — the spec they were written against is dead), on successful execute delivery, and on a passing verification.

### 1.4 Backoff

**[Implemented — v0.2]** All requeues after expiry, failed outcomes, and inconclusive verification use `packages/core/src/store.ts:Store.backoffFor`: `min(30s × 2^(attempt−1), 15min)` plus up to 20% jitter, written to the task's `run_after`. `claimNext` MUST NOT dispatch a task whose `run_after` is in the future.

## 2. Attempt accounting

**[Implemented — v0.2]** `claimNext` is the only place attempts are consumed: an `execute` claim sets `attempts = attempts + 1` on the task and carries that number as `claim.attempt`; a `verify` claim increments the task's separate `verify_attempts` counter. The budgets are:

- **Consume an execute attempt:** a `failed` worker outcome (retry or final), and lease expiry on an execute claim. Both compare `claim.attempt >= max_attempts` and transition the task to `failed` when the budget is spent (`completeExecute`, `expireClaimAndRequeue`). A `fail` verification verdict also ends the task as `failed` when `task.attempts >= max_attempts` (`completeVerify`, transition `failed`; `verification_failed_final` is the `reason` recorded in the `task.state` event data, not a transition name) — rework rounds draw on the same execute budget.
- **Refund the execute attempt** (set `attempts = claim.attempt − 1`): a voluntary `releaseClaim` (missing capability, runner-requested release, worker shutdown); every claim retired by `retireActiveClaims` (task revised, canceled, or superseded under a live worker); a planner round that delivers a plan (`completeExecute`, transition `planned` — planning rounds MUST NOT consume the execution retry budget); and a `scope_mismatch` outcome (the work returns to `planning` for routing with the original assignment preserved, guiding principle 6). Releases and refunds exist so that stopping safely is never penalized; only attempts that actually tried and failed count.
- **Verify budget:** `verify_attempts` is capped at the same `max_attempts`. An inconclusive verification (verifier outcome `failed`, or verify lease expiry) requeues the task to `delivered` with backoff until the cap, then transitions it to `blocked` with reason `verification could not complete after N attempts` (`verify_incomplete_final`) — never `failed`, because nothing was judged. A voluntary verify release refunds `verify_attempts` the same way. `verify_attempts` resets to 0 on every new delivery (`completeExecute`) and on task revision, so each delivered version gets a fresh verification budget.

## 3. Idempotency and fencing

### 3.1 One active claim, fencing tokens

**[Implemented — v0.2]** The atomic-claim guarantee is the partial unique index `idx_claims_active` on `claims(task_id, step) WHERE status = 'active'` (`packages/core/src/schema.ts:SCHEMA_SQL`): two active claims for the same task and step cannot exist, ever, regardless of races between processes. Every claim carries a random 16-byte `token`, and every step-finishing write — `completeStep`, `saveCheckpoint`, `releaseClaim`, `heartbeatClaim`, `setClaimSession` — MUST be fenced by it: the write resolves the token to an *active* claim first and is a no-op (or a typed refusal) otherwise. All read-then-write store transactions run as `BEGIN IMMEDIATE` so concurrent writers from the orchestrator, workers, and CLI serialize cleanly on the single SQLite file.

### 3.2 Stale writes are discarded but recorded

**[Implemented — v0.2]** `packages/core/src/store.ts:completeStep` is the single fenced write that advances the lifecycle. It validates the outcome against `WorkerOutcomeSchema` (refusal `invalid_outcome`), then checks the fence in order:

1. **Unknown or retired token** → `{ ok: false, reason: 'stale_token' }`; nothing changes.
2. **Expired lease** → the claim is expired *and the task is requeued inline* via `expireClaimAndRequeue` (the reaper only scans active claims, so leaving the task behind would orphan it in `executing`/`verifying`), and the refusal is `lease_expired`.
3. **Task missing or no longer in the expected state** (`executing` for execute, `verifying` for verify — e.g. canceled or revised underneath) → the claim is retired to `released` so the unique index never blocks the next claimant, and the refusal is `bad_state`.

In every refused case the attempted result MUST NOT mutate the task — a replacement may already own it. Whether it is *recorded* varies by path: the `lease_expired` and `bad_state` refusals record a run row with `outcome_status = 'stale'` carrying the discarded outcome's usage, so cost and the fact of the late write survive; the `stale_token` refusal returns immediately with **no** run row — the claim already ended, and its own run row (written at expiry, release, or retirement) carries no usage from this late write, whose cost therefore vanishes — and `invalid_outcome` returns before the transaction starts. The worker logs and drops the outcome (`packages/harness/src/worker.ts`: "discarding outcome"). **[Defined — target v0.3]** The `stale_token` path MUST also record the discarded outcome: `completeStep` resolves the token to its ended claim and appends a run row (`outcome_status = 'stale'`, transition `stale_discarded`) carrying the outcome's usage — `stale_token` is the common late-write case (the reaper already expired the claim), and its cost must not vanish from the ledger.

### 3.3 Worker-side completeStep retry

**[Implemented — v0.2]** `packages/harness/src/worker.ts:Worker.completeStepWithRetry` retries the fenced write up to 3 times, 250 ms apart, for *thrown* transient store errors (`SQLITE_BUSY` and friends) only. The same outcome object is resubmitted each time — safe because the fence makes the write idempotent per claim. A typed refusal (`stale_token`, `lease_expired`, `bad_state`, `invalid_outcome`) is a final answer and MUST NOT be retried. If the store still throws after the retries, the error propagates: the worker MUST NOT fabricate a `failed` outcome in its place, because that would record delivered work as a failure; the lease reaper requeues the task instead and the checkpoint survives.

### 3.4 The outcome file

**[Implemented — v0.2]** The preferred outcome channel is `<workspace>/.maop/outcome.json`. `prepareWorkspace` deletes any leftover file **before** each run, and `packages/harness/src/outcome.ts:parseOutcome` deletes it again after reading. The pre-run delete is what makes the file trustworthy: if it exists after the run, it was written by *this* attempt — a crash-abandoned file from a prior attempt can never be replayed as a fresh result. The text fallback accepts only the last top-level fenced ```json block of the final message; anything unparseable becomes a `failed` outcome and flows into the normal retry machinery.

## 4. External action reconciliation

External actions are side effects outside the shared record — messages sent, deployments triggered, money moved — where a blind retry can double the effect (guiding principles 8 and 10).

### 4.1 The outbox record

**[Implemented — v0.2]** Every external action MUST be enqueued in the `external_actions` table before dispatch (transactional outbox). The status field takes exactly these values (`packages/core/src/types.ts:ExternalAction`): `'pending' | 'in_flight' | 'succeeded' | 'failed' | 'unknown'`. `idempotency_key` is `UNIQUE`; `packages/core/src/store.ts:enqueueExternalAction` swallows the uniqueness violation and returns the existing row, so enqueueing is idempotent — the key, not the caller's memory, deduplicates. `claimNextExternalAction` atomically moves the oldest `pending` action to `in_flight`; `resolveExternalAction` records `succeeded`, `failed`, or `unknown` with the result payload and appends an `action.resolved` event.

### 4.2 Decision gating

**[Implemented — v0.2]** An action reserved for human approval (guiding principle 10) is linked to its approval via `external_actions.decision_id`, and `createDecision` stores a `payload_hash` (`packages/core/src/store.ts:payloadHash` — sha256 of `JSON.stringify(payload)`, which is key-order sensitive, not a canonical serialization). The binding is **recorded, not enforced**: nothing in v0.2 compares a decision's hash to an action's payload or checks `decision_id` before dispatch — `enqueueExternalAction`, `claimNextExternalAction`, and `resolveExternalAction` never read either field. **[Defined — target v0.3]** The dispatch gate of authority.md §5.5 enforces it: `claimNextExternalAction` MUST refuse an approval-required action whose decision is missing, unapproved, or whose `payload_hash` does not equal the hash of the action's payload — a material change after approval invalidates the approval and requires a new decision — and `payloadHash` MUST move to a canonical serialization (sorted keys) so equal payloads cannot hash unequal. Approval routing itself (the `awaiting_approval` state and `resolveDecision`) is specified in state-machine.md and authority.md.

### 4.3 The in-doubt contract

**[Implemented — v0.2]** `packages/core/src/store.ts:listUnreconciledActions` returns every `in_flight` or `unknown` action — the set in doubt after a crash: dispatch may or may not have reached the external system.

**[Implemented — v0.2]** An action in doubt MUST be reconciled against the external system — by querying it with the idempotency key or an equivalent provider-side identifier — before the action is dispatched again. Re-dispatching an `in_flight` or `unknown` action without reconciliation is a protocol violation. The store enforces the record side: `purge` refuses to delete any task with an unresolved (`pending`, `in_flight`, or `unknown`) action, so the idempotency key needed for reconciliation can never be destroyed while the question is open (§7).

**[Defined — target v0.3]** The dispatcher loop is specified as follows. A single dispatcher process (the orchestrator) claims actions with `claimNextExternalAction`, performs the external call carrying the idempotency key, and resolves the action in the same logical step. On startup, and before claiming any new action, the dispatcher MUST drain `listUnreconciledActions`: for each action it queries the external system; a confirmed effect resolves the action `succeeded` with the provider's evidence, a confirmed non-effect resolves it `failed` and MAY re-enqueue a fresh action under a new key, and an unanswerable query leaves it `unknown` and escalates per project policy by creating a `decision` (kind `external_action`) for the task's owner — the `unknown` state is an escalation trigger, not a retry queue. Each kind of external action MUST declare how it is reconciled (the provider query that answers "did this key take effect?") when it is registered; an action kind with no reconciliation procedure MUST be approved per-dispatch by a human.

### 4.4 Cancellation and supersession

**[Implemented — v0.2]** Nothing special happens to a canceled or superseded task's external actions: `cancelTask` and `supersedeTask` only retire claims and transition the task (packages/core/src/store.ts:cancelTask, supersedeTask), and `claimNextExternalAction` selects `pending` actions regardless of task state — a canceled task's pending action would still be dispatched. The purge rescue (§7) is the only protection: the rows survive until resolved.

**[Defined — target v0.3]** Guiding principle 11 requires cancellation or supersession to prevent pending steps from starting and to trigger reconciliation of actions already in flight (state-machine.md §9 delegates the rule here). In the same transaction as the terminal transition: every `pending` external action linked to the task is resolved `failed` with result `{ withheld: 'canceled' | 'superseded' }` and an `action.resolved` event — it was never dispatched, needs no reconciliation, and MUST NOT be dispatched later; every `in_flight` or `unknown` action is left unresolved and MUST be reconciled by the ordinary drain of §4.3 — the external effect may already exist, and the terminal task state does not excuse the reconciliation. When reconciliation confirms an effect for a canceled or superseded task, the dispatcher MUST escalate by creating a `decision` for the task's owner; any compensating action is a new task, never an automatic rollback. The purge rescue already guarantees these records survive until the question closes.

## 5. Evidence of delivery

### 5.1 Deliveries

**[Implemented — v0.2]** A `delivered` execute outcome writes one row to `deliveries` via `packages/core/src/store.ts:Store.recordDelivery` (called inside `completeStep`), carrying the task `revision` and `attempt`, the `ArtifactRefSchema` artifact (kind `git`/`files`/`text`/`none`, with repo, branch, commit, paths, and an always-present prose `summary`), the `checks` array (`CheckResultSchema`: name, pass/fail/skipped, detail), the `unresolved` items, and free-form `evidence`. A delivery with no artifact reported still records `{ kind: 'none' }` with the worker's notes as summary — the record MUST read on its own. A planner delivery that includes an artifact also records it.

### 5.2 Verifications

**[Implemented — v0.2]** A concluded verification writes one row to `verifications` (`completeVerify`): the `pass`/`fail` verdict, the criterion-level results (`CriterionResultSchema`: criterion, pass/fail/unchecked, evidence — guiding principle 7's "criterion-level evidence"), free-form evidence, the verifying actor, and `delivery_id` linking the verdict to the exact delivery judged (`latestDelivery`). Verification evidence is append-only: rework produces a new delivery and a new verification row, never an edit.

### 5.3 The events audit spine

**[Implemented — v0.2]** Every mutation appends to the `events` table (monotonic `seq`, task id, type from `packages/core/src/types.ts:EVENT`, actor, data). Claims, releases, expiries, checkpoints, deliveries, verifications, presentations, decisions, external actions, runs, and purges all leave events; the event log is the ordered answer to "what happened to this task and who did it". Events are the audit spine, not the state: task state lives on the task row, and consumers MUST NOT reconstruct state from events alone.

### 5.4 Runs: cost and provenance

**[Implemented — v0.2]** Every claim that ends — completed, stale, released, or expired — produces exactly one row in `runs` (`packages/core/src/store.ts:Store.recordRun`, invoked inside the same transaction at every terminal point of a claim): task, claim, step, role and the claim's recorded `role_version` (the worker's loaded catalog version — role-catalog.md §4; since v0.3 the claim-time pin guard guarantees it equals the pin whenever the role is pinned, task-records.md §5.2), agent id, runner kind, model, token counts, cost, turns, duration, the outcome status, the store transition it produced, and the runner session id. The harness guarantees provenance even when the runner forgets to tag usage by stamping `usage.runner` itself. Runs are the cost ledger (`roleStats`, `taskCost` aggregate them) and the answer to "which agent, under which role version, produced this".

## 6. Presentation and acknowledgment

**[Implemented — v0.2]** Presentation is its own recorded event, separate from delivery and verification (guiding principle 7). `packages/core/src/store.ts:recordPresentation` accepts only a `verified` task, transitions it to `presented`, and appends `presentation.recorded` naming the recipient (the task's owner). The orchestrator presents every `verified` task on its tick.

**[Implemented — v0.2]** The `requiresAck` gate (`TaskSpecInputSchema.requiresAck`): when false, `recordPresentation` auto-closes the task `presented → done` in the same transaction with `autoAck: true` in the event data. When true, the task MUST stay `presented` until `packages/core/src/store.ts:acknowledgeTask` records the acknowledgment; the acknowledging actor is recorded in the state event's `ackBy` field, and only a `presented` task can be acknowledged. Acknowledgment is a statement by the recipient (via CLI `maop task ack` or the API), never inferred.

**[Defined — target v0.3]** Delivery of the presentation to an *external* recipient (a posted message, an opened PR comment) is an external action under §4: it MUST carry an idempotency key, and the provider's response recorded on the resolved action is the evidence of delivery. Presentation in the record and delivery to the human are distinct facts and are recorded separately.

## 7. Retention: the purge contract

**[Implemented — v0.2]** `packages/core/src/store.ts:Store.purge` is the only sanctioned deletion path. Its contract:

- **Terminal + cutoff only.** Candidates are tasks whose state is in the requested set — every requested state MUST be one of `done`, `canceled`, `superseded`, `failed` (`PURGEABLE_STATES`); the default set excludes `failed` — and whose `updated_at` is older than the cutoff. A non-terminal state in the request is an error, not a skip.
- **Rescue rules.** A candidate is rescued (skipped, with a recorded reason) when any of the following holds: it has a **pending decision**; it carries an **active claim** (defense in depth — a terminal task should never have one, but purging would delete the claim out from under a live worker); it has an **unresolved external action** (`pending`/`in_flight`/`unknown` — the idempotency key must survive until reconciliation, §4.3); a **child** of it survives; a **surviving task depends on it** (`deps`); or a **surviving task's `superseded_by` points at it**. Rescues are transitive and computed to a fixpoint: a rescued task counts as live for everything it depends on and for its parent, so no purge can leave a dangling parent, dep, or supersession pointer.
- **What is removed.** For each purged task id, the rows in `tasks`, `task_revisions`, `claims`, `events`, `deliveries`, `verifications`, `checkpoints`, `runs`, `decisions`, and `external_actions` — the task's whole history, atomically, in one transaction (chunked only to respect SQLite's bound-variable cap).
- **Dry-run parity.** `dryRun: true` runs the identical candidate selection, rescue fixpoint, and per-table accounting inside the same transaction shape, counting instead of deleting. The returned `PurgeResult` (task ids, per-table counts, skipped list with reasons) MUST be the same the real run would produce against the same database.
- **One global audit event.** A real purge appends exactly one `purge` event with a null task id — per-task events would be deleted with the task — recording the task count, cutoff, states, and per-table counts. A dry run appends nothing.
