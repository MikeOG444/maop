# Harness Interface

This document is the normative contract between the MAOP orchestrator and any worker harness or runtime that executes assignments. It defines the assignment a harness receives, the outcome it must return, the two reporting channels, portable checkpoints, cancellation and expiry semantics, and the conformance checklist a new runner must pass. The key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as in RFC 2119. It makes precise the "Worker harness contract" section of docs/guiding-principles.md. Sibling specs: task-records.md (record shapes), state-machine.md (transitions this contract feeds), role-catalog.md (role configuration), authority.md (scoped access), execution.md (claims, idempotency, reconciliation).

## 1. Parties and terms

**[Implemented — v0.2]** The *worker* is the pull-based harness loop (`packages/harness/src/worker.ts:Worker`). The *runner* is the pluggable runtime adapter that actually executes one assignment (`packages/harness/src/runners/types.ts:Runner`); v0.2 ships three kinds, `mock`, `claude`, and `herder` (`packages/harness/src/runners/index.ts:RUNNER_KINDS`). The *agent* is the model session the runner hosts. All coordination goes through the shared record (`packages/core/src/store.ts:Store`); a worker MUST NOT talk to the orchestrator directly.

## 2. The assignment

**[Implemented — v0.2]** A harness obtains work only by claiming it: `Store.claimNext` (packages/core/src/store.ts:claimNext) atomically selects one eligible task step and returns an `Assignment` (packages/core/src/types.ts:Assignment) with exactly four parts:

1. **`claim`** (`packages/core/src/types.ts:Claim`) — task id, task `revision`, `step` (`execute` | `verify`; `present` is reserved), `attempt`, `agentId`, `role`, `roleVersion` (the worker-reported content-hash version of the role as loaded from its catalog; for a **pinned** role the claim-time pin guard guarantees it equals the pin — a mismatching candidate is skipped and no claim is issued, see role-catalog.md §5 and task-records.md §5.2), the **fencing `token`** (16 random bytes, hex), `claimedAt`, `expiresAt` (the lease), and `heartbeatAt`. The token is the only credential a harness holds: every durable write it makes (checkpoint, step completion) is fenced by it.
2. **`task`** (`packages/core/src/types.ts:Task`) — the full task spec: outcome, owner, acceptance criteria, `scope` (repo, branch, paths, constraints, notes), deps, context references, `maxAttempts`.
3. **`checkpoint`** — the saved resumable progress for this task+step, or `null` (section 6).
4. **`approvals`** — the approved `Decision` records attached to the task, so a resumed worker can see what a human already authorized (see authority.md).

Eligibility inside `claimNext` is: `ready → execute` for a worker offering the task's role, `planning → execute` for the `planner` role only, `delivered → verify` for the task's `verifyRole`. Dependencies gate `execute` claims (planning may proceed while deps run). Since v0.3 three claim-time guards apply in the same transaction: project membership for registered workers (authority.md §3.3), role-pin matching (task-records.md §5.2), and no self-verification unless waived (authority.md §4.3). Execute claims consume `task.attempts`; verify claims consume the separate `task.verifyAttempts` budget. A partial unique index on active claims (`packages/core/src/schema.ts:idx_claims_active`) makes double-claims impossible: at most one active claim per task+step exists, ever.

**[Implemented — v0.2]** The harness then composes the *written handoff*: `buildPrompt` (packages/harness/src/prompt.ts:buildPrompt) renders the entire assignment — task, criteria, scope, context, dependency delivery summaries, prior deliveries and verifications on rework (`attempt > 1`), the saved checkpoint, approved decisions, the step instructions, and the outcome protocol — into one prompt. `buildSystemPromptAppend` (packages/harness/src/prompt.ts:buildSystemPromptAppend) carries the role's instructions plus the role-boundary reminder. The agent has no store access; the prompt MUST be self-sufficient (guiding principle 1). A runner that cannot inject a system prompt MUST still deliver the role instructions — the herder runner prepends them to the piped prompt inside a `<role-instructions>` block (`packages/harness/src/runners/herder.ts:HerderRunner.run`) — because silently dropping them would void the role's specialization (principle 5).

### 2.1 Workspace rules

**[Implemented — v0.2]** `prepareWorkspace` (packages/harness/src/workspace.ts:prepareWorkspace) provisions one isolated checkout per task at `<workspacesDir>/<taskId>`:

- With `task.scope.repo` set: clone on first use; check out `task.scope.branch`, defaulting to `task/<taskId>` (agents commit on task branches, principle 9). A directory that is not itself a working-tree root (half-finished clone, stale non-repo leftover) MUST be deleted and re-cloned so one bad attempt cannot poison every retry. A valid existing checkout is reused, so a retry resumes the working tree.
- Without a repo: a plain directory.
- Always: create `<workspace>/.maop/` and **delete any leftover `.maop/outcome.json` before the run**. This pre-run deletion is the stale-outcome guard: when the file exists after the run, it was written by *this* attempt.

**[Implemented — v0.4]** Project workspaces. When a task's project is registered with a repository (`store.projects`, and `scope.repo` is unset or names that path: `GitDeliveries.repoProject`, packages/core/src/git-delivery.ts), an execute claim — planner runs included — provisions its workspace with `prepareProjectWorkspace` (packages/harness/src/hub.ts) instead:

- The worker MUST NOT write to the owner's repository. Workspaces clone the project's **hub**, a MAOP-owned bare mirror at `<workspacesDir>/_hub/<projectId>.git` (created on first use with `git init --bare`, refreshed by fetching the project's branches into `refs/remotes/project/*`; it allows fetch by SHA). The hub also holds `refs/heads/task/<taskId>`, `refs/heads/maop/integrate/<parentId>`, `refs/maop/commits/<sha>` for every saved commit, and `refs/maop/base/<rootId>`.
- The branch is `scope.branch`, else `task/<taskId>`, created at the tree's **pinned base**: `scope.baseCommit` / `scope.baseBranch` on the root task (pinned at release). When the root has none, the project repository's committed `HEAD` at first workspace creation is pinned on the root by `GitDeliveries.pinBase` (event `delivery.base_pinned`; not a spec revision), so every task of the tree starts from the same commit. Uncommitted changes in the owner's checkout are never visible to agents. A valid hub clone is reused (a retry resumes it, or the hub's saved task branch); anything else in its place is rebuilt. `/.maop/` is added to the clone's `info/exclude`.
- For a non-planner execute claim, the verified commits of the task's satisfied dependencies in the same project (`GitDeliveries.prerequisiteCommits`, dependency order — a combined parent's children included), preceded by those of every ancestor's satisfied non-child dependencies (outermost ancestor first: what the task's parent chain was promised, so a sub-task of a parent that depends on a code task builds on that commit), each at most once, are merged into the branch unless it already contains them. A merge conflict MUST NOT be retried blindly: the merge is aborted, the agent does not run, and the step completes as `blocked` with a reason starting `Prerequisite conflict:` that names the prerequisite tasks (and the task's own branch when it is involved) and the conflicting files.
- The prompt carries a `Workspace` section (`PromptExtras.workspaceNotes`) naming the base, the branch and the merged prerequisites.
- After the run, a `delivered` outcome with a `git` artifact has its commit saved to the hub (`saveToHub`: the task branch and `refs/maop/commits/<sha>`) **before** the delivery is recorded, so a delivered commit never exists only in a workspace; the artifact's `repo`, `branch`, full `commit` and `base` are filled in by the harness. If the commit cannot be saved, the outcome becomes `failed` (an ordinary retry). The mock runner can make a real commit for tests (`scope.mock.commit = { files?, append?, message?, summary? }`).

Verification of a git delivery keeps `prepareVerifyWorkspace` (a clean clone detached at exactly the recorded commit); when the commit is in neither the repository nor the execution workspace it is fetched from the project hub. Tasks outside a repository project keep the behavior above unchanged.

**[Implemented — v0.2]** Skill vendoring: the role's pinned skills are installed into the workspace via `installSkillsIntoWorkspace` (packages/catalog, called from `Worker.tick`). Skill installation failure is non-fatal — the run proceeds and the failure is logged, because most roles can work without their skills.

### 2.2 The runner boundary

**[Implemented — v0.2]** The worker hands the runner a `RunContext` (packages/harness/src/runners/types.ts:RunContext): the assignment, the pinned role, `workspaceDir`, `prompt`, `systemPromptAppend`, `timeoutMs` (from `RoleConfig.timeoutMinutes`), an `AbortSignal`, and an `onSession` callback. The runner MUST call `onSession` as soon as it knows its session id — the worker records it on the claim (`Store.setClaimSession`) so humans can find the session even if everything after that point fails. The runner returns a `RunResult`: either an outcome (`RunOutcomeResult`) or a release request (`RunReleaseResult`, section 7.3).

## 3. The outcome schema

**[Implemented — v0.2]** The outcome is `WorkerOutcomeSchema` (packages/core/src/types.ts:WorkerOutcomeSchema), validated again inside the store on write. Field by field:

| Field | Type / legal values | Contract |
| --- | --- | --- |
| `status` | `delivered` \| `blocked` \| `awaiting_approval` \| `scope_mismatch` \| `failed` | REQUIRED. See 3.1. |
| `artifact` | `ArtifactRefSchema`: `kind` (`git`\|`files`\|`text`\|`none`), `repo?`, `branch?`, `commit?`, `paths?`, required prose `summary`, `content?` | What was produced. Expected with `delivered` on an execute step; the `summary` MUST read on its own. |
| `checks` | `[{ name, status: pass\|fail\|skipped, detail? }]` | Checks the worker itself ran. Defaults to `[]`. |
| `unresolved` | `string[]` | Open items the verifier or next worker must know. Defaults to `[]`. |
| `evidence` | `string?` | Prose or pointers backing the checks. |
| `verification` | `{ verdict: pass\|fail, criteria: [{ id, criterion?, status: pass\|fail\|unchecked, evidence }], evidence? }`: exactly one result with evidence per recorded criterion id (matched by id, else exact text). The store rejects a result for a criterion that was never recorded, a missing or duplicate result, missing evidence, a non-pass result under a `pass` verdict, and a delivery made stale by a later spec revision. A rejected verification is not recorded and the task retries verification (`checkVerification`). An accepted one records the exact version it checked as `subject`: the delivery id plus its content sha256 (inline text) or its commit SHA and checks (code). Deliveries must carry that version: text needs stored content, code a commit SHA and at least one check (`checkDeliveryVersion`). A code delivery is verified in a clean checkout, rebuilt every time, detached at the recorded commit and never the task branch tip (`prepareVerifyWorkspace`, under `<workspacesDir>/<taskId>.verify`). The commit comes from the repository, or from the task's execution workspace when it was not pushed. If the delivery records no commit, or the commit is unavailable, setup fails, the verifier never runs, and the attempt retries.  | **Verify step only, and REQUIRED there with `status: "delivered"`.** A verify outcome of `delivered` without a `verification` object does not conclude verification: the store treats it as an incomplete attempt and requeues with backoff (`store.ts:completeVerify`, transition `verify_retry`). |
| `blocker` | `{ reason, needs?, ownerHint?, revisitAt? }` | Expected with `status: "blocked"`: what is needed, who can unblock, when to revisit (principle 11). Prompt contract only (prompt.ts `OUTCOME_FIELDS`): the schema leaves it optional, and the store tolerates absence — a `blocked` outcome without one falls back to `notes ?? 'blocked'` for `blockedReason` (store.ts:completeExecute). |
| `approval` | `{ title, description, kind: external_action\|decision, payload? }` | Expected with `status: "awaiting_approval"`; prompt contract only — the schema leaves it optional, and the store synthesizes a default decision (`Approval needed: <task.title>`) when it is missing (store.ts:completeExecute). The store turns it into a pending `Decision`; `payload` is hashed so a material change is detectable (principle 10, authority.md). |
| `plan` | `PlanOutputSchema`: `{ children: PlanChildSchema[], role?, notes? }`; a child is a task spec plus optional `key` and `dependsOn` (sibling keys); a child that omits `project` inherits the parent's | **Honored only when the claim's role is `planner`** (`store.ts:completeExecute` checks `claim.role === PLANNER_ROLE`). Any other role's `plan` is ignored — decomposition authority comes from the assignment, not the agent. |
| `checkpoint` | any JSON value | Resumable progress for a replacement worker (section 6). |
| `notes` | `string?` | Free-form. |
| `usage` | `UsageSchema` (section 3.2) | Cost, tokens, session and provenance. |

### 3.1 Status semantics

**[Implemented — v0.2]** On an execute step the store maps status to a transition (`store.ts:completeExecute`): `delivered` records a `Delivery` and moves the task to `delivered` (or applies the plan and refunds the attempt, for the planner); `blocked` → `blocked` with the blocker recorded; `awaiting_approval` → `awaiting_approval` with a pending decision created; `scope_mismatch` → `planning` with the attempt refunded (the original assignment keeps its scope — principle 6); `failed` → retry with exponential backoff, or terminal `failed` on the final attempt. Verify-step mappings are in state-machine.md. A status is *legal* only where this table gives it a transition: `scope_mismatch` and `awaiting_approval` are execute-step statuses; on a verify step anything other than `delivered`-with-verification or `blocked` counts as an inconclusive attempt.

### 3.2 Usage and provenance — who fills what

**[Implemented — v0.2]** `UsageSchema` (packages/core/src/types.ts:UsageSchema): `inputTokens?`, `outputTokens?`, `costUsd?`, `numTurns?`, `sessionId?`, `model?`, `runner?`. The merge rules, uniform across runners:

- **Runner-authoritative fields overwrite agent-reported ones.** The claude runner spreads its own fields last — `inputTokens`, `outputTokens`, `costUsd`, `numTurns`, and `sessionId` measured from the SDK result message, plus `runner: 'claude'`, win over anything the agent wrote (`runners/claude.ts:ClaudeRunner.run`). `model` is the exception: the runner sets it to the role's *configured* alias (`role.model`), not a value measured from the SDK result, and when the role config names no model the field is dropped before the spread, so an agent-reported `usage.model` survives — in practice the one way a recorded `Usage.model` can "differ from the role's configured alias" (types.ts). The herder runner owns `sessionId` and `runner` (it spreads them last) and invents no `model`, since herder reports none; agent-reported token and cost fields stand (`runners/herder.ts`). The mock runner owns `model: "mock"`, `runner: "mock"` (`runners/mock.ts:withRunnerUsage`).
- **Agent-reported fields survive only where the runner is silent.** An agent MAY report tokens or cost; it MUST NOT expect its `usage.sessionId` to survive a runner that knows its own.
- **Worker fallback:** even when a runner forgets provenance, the worker stamps `usage.runner` with its runner kind, runner-set fields winning (`worker.ts:tick`: `outcome.usage = { runner: this.runnerKind, ...outcome.usage }`).

A new runner MUST follow the same direction: fields it can measure are authoritative and spread last; fields it cannot measure are left to the agent, never fabricated.

## 4. The two reporting channels

**[Implemented — v0.2]** The agent reports its outcome through two channels, and the prompt instructs it to use both (`prompt.ts`, "Outcome protocol"). `parseOutcome` (packages/harness/src/outcome.ts:parseOutcome) resolves them with these exact rules:

1. **The outcome file wins.** If `<workspace>/.maop/outcome.json` exists, it is read, deleted, and parsed against `WorkerOutcomeSchema`. Because `prepareWorkspace` deleted any leftover file before the run, an existing file was written by this attempt and is trusted. The file is also deleted after reading, whether or not it parses.
2. **Fallback: the last top-level fenced block.** Otherwise, only the **last** top-level fenced ```` ```json ```` block of the agent's final message is considered. The scan is line-based: a json block opens only on an unindented ```` ```json ```` line outside any other fence, and **any** other unindented fence opens an outer container whose entire contents — quoted examples included — are skipped: a fence of four or more backticks, a `~~~` fence, and equally an ordinary three-backtick fence with any other info string (```` ```python ````, ```` ```text ````), per the catch-all else branch of `fencedJsonBlocks` (packages/harness/src/outcome.ts:fencedJsonBlocks). A ```` ```json ```` line inside such a container is never a candidate. Indented or nested blocks are never candidates. This keeps the prompt's own protocol examples, restated by the agent, from being mistaken for the real outcome; taking any block but the last would let a trailing quoted example shadow real output.
3. **Fallback of last resort.** Anything unparseable (bad JSON, missing `status`, schema failure) becomes a `failed` outcome carrying the parse problems and a 500-character excerpt; the store's retry/backoff machinery handles it from there. The harness MUST NOT drop a run on the floor for a malformed report.

A runner with no final-message text (herder) relies on the file channel alone: it calls `parseOutcome('', workspaceDir)` after a successful session, so an agent under such a runner MUST write the file.

## 5. The fenced write

**[Implemented — v0.2]** The worker reports through exactly one call: `Store.completeStep(token, outcome, agentId)` (packages/core/src/store.ts:completeStep). The store re-validates the outcome, then enforces fencing inside one transaction: a token that is not an active claim is rejected (`stale_token`); an active claim past its `expiresAt` is expired *and its task requeued* on the spot, the late write discarded and recorded as a `stale` run (`lease_expired`); a task that moved on without the claim (canceled, revised) retires the claim and rejects the write (`bad_state`). One result per step: after a successful `completeStep` the claim is `completed` and no second write can land.

**[Implemented — v0.2]** Reporting errors MUST NOT fabricate outcomes. The worker retries a *transient* store error (SQLITE_BUSY and friends) up to 3 times at 250 ms, resubmitting the same outcome under the same still-active claim — safe because the write is fenced (`worker.ts:completeStepWithRetry`). If the store still throws, the error propagates and the lease reaper requeues the task; converting it into a synthetic `failed` outcome would record delivered work as a failure. Likewise a runner setup/execution error maps to a `failed` outcome, but an error while *reporting* never does.

## 6. Portable checkpoints

Checkpoints are what make the portability promise real: stop a worker after it saves a checkpoint, and a different runtime must resume from the shared record alone (guiding-principles.md, "Portability test").

**[Implemented — v0.2]** Storage and fencing: one checkpoint row per task+step (`packages/core/src/schema.ts` `checkpoints` table). `Store.saveCheckpoint(token, data)` writes only under a current, unexpired claim token; `Store.getCheckpoint` feeds `Assignment.checkpoint`, and `buildPrompt` renders it to the next agent with the instruction to reuse completed results. Deletion: on execute-step completion (`delivered` and `planned` transitions), on verify pass, on task revision (`reviseTask` deletes all of the task's checkpoints — a revision supersedes the spec they were written against), and on purge. Cancellation and supersession do **not** delete checkpoints: `cancelTask` and `supersedeTask` only retire claims and transition the task, so the rows linger harmlessly on the terminal task until purge — a terminal task can never be claimed again (execution.md §1.3 states the same deletion rule). Lease expiry and claim release preserve the checkpoint — that is the whole point of the reaper's "requeue with checkpoints preserved".

**[Defined — target v0.3]** Persistence from outcomes: `completeStep` MUST persist a non-null `outcome.checkpoint` via the same fenced path (`saveCheckpoint` semantics, inside the `completeStep` transaction, before the state transition) for the non-terminal execute transitions `blocked`, `awaiting_approval`, `scope_mismatch`, and `retry`. In v0.2 the field is accepted and schema-validated but not written to the `checkpoints` table; the only durable copy is whatever the agent left in the workspace. v0.3 closes this gap. Runtimes MAY additionally call `saveCheckpoint` mid-run (e.g. on a cancellation signal) under the same token.

**[Defined — target v0.3]** Checkpoint content rules — what portability requires:

- A checkpoint MUST be a self-describing JSON value (it is stored as serialized JSON and replayed into a different runtime's prompt). Anything that does not survive `JSON.stringify` round-tripping is non-conformant.
- A checkpoint MUST NOT contain runtime-private handles: no session ids, conversation ids, process ids, file descriptors, in-memory object references, runner-local cache keys, or absolute paths into a runner's private state. **Session ids go in `usage.sessionId`, never in the checkpoint**: the session id is provenance for audit and same-runtime resume, while the checkpoint must let a *different* runtime resume cold.
- Workspace-relative paths MAY appear (the replacement gets the same per-task checkout); paths outside the workspace MUST NOT.
- A checkpoint SHOULD record: completed sub-results (so they are reused, not redone), the next intended action, decisions already made within scope and their rationale, and references into the shared record (task ids, delivery ids, commit SHAs) rather than copies of it.
- External actions in flight MUST be referenced by their idempotency key (see execution.md) so the resuming worker reconciles instead of repeating.
- Size: a checkpoint SHOULD stay under 64 KiB serialized; it is a pointer-rich summary, not a transcript.

The conformance meaning of "portable": a checkpoint written under runner A, replayed by `buildPrompt` into runner B (the mock runner in tests), must let B explain prior decisions and continue without consulting A.

## 7. Cancellation, expiry, and release

### 7.1 Leases and heartbeats

**[Implemented — v0.2]** Every claim carries a lease (`Claim.expiresAt`; default `leaseMs` 5 minutes, packages/core/src/config.ts). The worker heartbeats on an interval of `max(1000, leaseMs/3)`, renewing the lease with `Store.heartbeatClaim(token, leaseMs)` (`worker.ts:tick`). The worker-liveness row is refreshed separately by `Store.heartbeatWorker` every 10 s (`WORKER_HEARTBEAT_MS`), inside the orchestrator's 30 s offline cutoff whatever the lease length. The heartbeat starts *before* workspace preparation, so a slow clone cannot let the lease lapse. `heartbeatClaim` returning `false` is definitive: the claim is no longer active, and the worker MUST abort the run immediately (it fires the `AbortSignal`). A transient store error during heartbeat keeps the run alive and retries — only a definitive loss aborts.

**[Implemented — v0.2]** The orchestrator's reaper (`packages/orchestrator/src/orchestrator.ts` calling `Store.reapExpiredClaims`) expires lapsed claims and requeues their tasks with checkpoints preserved, applying backoff, or fails/blocks the task on the final attempt (`store.ts:expireClaimAndRequeue`).

**A harness MUST either stop work on lease loss or accept that its write will be fenced.** There is no third option: the fenced `completeStep` path (section 5) discards late writes from stale claims by construction, and a replacement may already hold a fresh claim. A conforming runtime propagates the `RunContext.signal` into its execution engine (the claude runner aborts the SDK query; the herder runner kills the wait and archives the session) rather than letting the agent run to completion unobserved.

### 7.2 Timeouts

**[Implemented — v0.2]** `RunContext.timeoutMs` comes from the role (`RoleConfig.timeoutMinutes`). The claude runner enforces it with its own timer and reports a `failed` outcome (`timeout after <ms>ms`) carrying session provenance; the store's retry/backoff handles it. The herder runner instead treats timeout as a **release** (7.3), because failing the attempt would burn retry budget on a run that produced no verdict. Both are conformant; a new runner MUST pick one of the two and document it.

**[Implemented — v0.3]** The worker additionally backstops every runner: `Worker.tick` wraps `runner.run` in `runWithBackstop` (exported from `packages/harness/src/worker.ts`, re-exported from `packages/harness/src/index.ts`; grace `BACKSTOP_GRACE_MS` = 30 s), which arms a worker-owned timer at `timeoutMs` + the runner's declared `overheadMs` + 30 s grace (clamped to the 32-bit `setTimeout` maximum of 2³¹−1 ms — a larger delay would be clamped by Node to 1 ms and fire the backstop instantly) and **races** the runner's promise against it — a runner whose promise never settles cannot wedge the worker. `Runner.overheadMs` (packages/harness/src/runners/types.ts) is the runner's declared worst-case non-execution overhead: time `run` legitimately spends outside the agent's `timeoutMs` window. The herder runner declares 120 s, sized to its own budgets — up to 60 s for `session new`, 30 s of kill headroom its `session wait` child gets beyond `timeoutMs`, and up to ~20 s for archive — so its native exit-4 timeout-release (which refunds the attempt by design) wins the race against the backstop; a runner that declares no overhead (claude, mock) gets the bare 30 s grace past `timeoutMs`. The timer is armed only after `run(ctx)` has been invoked successfully, so a synchronous throw propagates with no timer left behind. When the backstop fires it resolves the `failed` outcome `worker backstop timeout after <ms>ms` *before* calling `abort.abort(...)` on the same `AbortController` the worker already uses for lease loss and shutdown — those aborts propagate unchanged — so the backstop outcome deterministically wins over a cooperating runner's synchronous abort rejection, and any late settlement is swallowed. A release the runner produces only *after* the backstop fired is superseded by the `failed` outcome (a release there would refund the attempt and requeue a task whose runner ignores timeouts). The worker's `usage.runner` provenance fallback stamps backstop outcomes like any other. A runner that enforces nothing and declares no overhead (mock) is therefore bounded at `timeoutMs` + 30 s.

### 7.3 Release — "I cannot finish"

**[Implemented — v0.2]** Two voluntary paths return work without consuming an attempt:

- **Worker-level readiness release.** If readiness fails after a claim (role not in catalog; by extension a missing capability, source, or permission), the worker calls `Store.releaseClaim(token, agentId, reason)` instead of running. The task returns to its pre-claim state, the attempt counter is refunded, and a `released` run row records the reason.
- **Runner-requested release.** A runner returns `RunReleaseResult` (`{ release: true, reason, sessionId? }`, packages/harness/src/runners/types.ts) and the worker releases the claim. The synthesized internal outcome is never reported through `completeStep`.

**[Implemented — v0.3]** Shutdown is graceful, not a release: the first `SIGTERM`/`SIGINT` only stops new claims — the in-flight attempt finishes and completes its fenced write, the worker marks itself offline, and the process exits 0; a second signal force-exits 130 and the lease reaper requeues the work from its checkpoint (`worker.ts:run`). A worker spawned by the pool additionally exits on its own after `--idle-exit` ms without a successful claim (pool.md §5).

### 7.4 Worked example: herder's exit-code mapping

**[Implemented — v0.2]** The herder runner (`packages/harness/src/runners/herder.ts:HerderRunner`) shows how a daemon-hosted runtime maps its native protocol onto this contract. `herder session wait` exit codes: **0** (done) → parse the outcome file (`parseOutcome('', workspaceDir)`); **2** (needs a human) → an `awaiting_approval` outcome surfacing the escalation in the decision inbox, session kept alive for the human; **4** or a killed wait (timeout) → archive the session, then request a **release** so no attempt is consumed; **3** or anything else → a `failed` outcome with the exit detail. Every path that abandons the session archives it — a daemon session outlives the worker process, and an orphan would keep editing the shared per-task workspace while the next attempt works in the same checkout. The session id is reported via `onSession` the moment it is known and rides in `usage.sessionId`, spread last (runner-owned).

## 8. Conformance: the portability test

**[Implemented — v0.2]** The mock runner (`packages/harness/src/runners/mock.ts:MockRunner`) is the conformance baseline: it is deterministic, honors the abort signal, applies the standard usage merge, and lets a task pin exact outcomes per step via `task.scope.mock = { execute?, verify? }` — which is also how the test suite drives every path below through the real store.

**[Defined — target v0.3]** A new runner is conformant when it passes this checklist, each case driven end to end through `claimNext` → run → `completeStep` against a real store, asserting the resulting task state and run row:

1. **Deliver** — execute step returns `delivered` with an artifact; task reaches `delivered`; checks and evidence recorded; verify step returns `delivered` + `verification` verdict `pass`; task reaches `verified`.
2. **Block** — `blocked` with a `blocker`; task reaches `blocked` with `blockedReason` set.
3. **Await approval** — `awaiting_approval` with an `approval`; a pending `Decision` exists; task reaches `awaiting_approval`.
4. **Scope mismatch** — `scope_mismatch`; task returns to `planning`; the attempt is refunded.
5. **Fail** — `failed` below `maxAttempts` requeues with backoff; on the final attempt the task is terminally `failed`.
6. **Timeout** — the runner enforces `timeoutMs` and takes exactly one documented path: a `failed` outcome (claude-style) or a release (herder-style); either way the run ends and nothing writes after the deadline without fencing. (The worker's backstop of §7.2 — implemented in v0.3 — bounds a non-enforcing runner at `timeoutMs` + 30 s regardless, but conformance still asks the runner to enforce natively so its documented path, not the backstop's generic failure, is what the record shows.)
7. **Release** — the runner's release path (or the worker's readiness release) returns the task to its pre-claim state without consuming an attempt.

Plus three cross-cutting obligations verified alongside: the abort signal stops the run (a lease lost mid-run produces no accepted write); `onSession` fires before the run can fail, when a session id exists; and usage provenance follows section 3.2 (runner-owned fields last). Finally the checkpoint portability test of section 6: a run stopped after saving a checkpoint resumes on the mock runner from the shared record alone.

## 9. Open questions

- Should mid-run `saveCheckpoint` get a harness-side cadence (e.g. piggyback on the heartbeat) or stay agent-initiated only?
- Does `present` become a third claimable step served by harnesses, or an orchestrator-internal action (see state-machine.md)?
- Should the conformance checklist ship as an executable suite (`maop runner certify <kind>`) rather than tests copied per runner?
