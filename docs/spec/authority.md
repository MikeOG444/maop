# Project Authority

This document is the normative specification of authority in MAOP: who may act, on what, with which grant, and where each rule is enforced. It covers task-scoped access, projects and cross-project assignment, verifier independence, approval rules, task-branch discipline, branch protection, worktrees, merge authority, and deployment. The key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as in RFC 2119. Each requirement block is marked **[Implemented — v0.2]** or **[Implemented — v0.3]** (the code does this today, naming the release that shipped it) or **[Defined — target v0.3]** (specified ahead of implementation); every [Defined] rule names its enforcement point, and rules that are currently only procedural are called out as such — authority that nothing enforces is a documented human procedure, not a guarantee. Sibling specs: task-records.md (record shapes), state-machine.md (transitions), role-catalog.md (roles and pins), harness.md (assignment/outcome contract), execution.md (claims, idempotency, reconciliation).

## 1. Authority model

1.1 **[Implemented — v0.2]** Three kinds of principal act on the shared record: humans (recorded as `human:<name>` in owner/actor fields), agents (`agent:<workerId>`, set in `packages/harness/src/worker.ts:Worker`), and the system daemons (`orchestrator`, `system`). Every task-lifecycle mutation of the shared record appends an event naming its actor (`packages/core/src/store.ts:Store.event`). Not every write does: `Store.heartbeatClaim`, `Store.setClaimSession`, `Store.heartbeatWorker`, and — most consequentially for this spec — `Store.pinRole` (which upserts `role_pins` with `approved_by`) mutate rows without appending an event, and `Store.markWorkerOffline` appends only when the row actually changed. **[Defined — target v0.3]** `Store.pinRole` MUST append an event naming the role, version, and approver: a role-pin approval is an exercise of authority and MUST be witnessed on the audit spine (task-records.md §6.1).

1.2 **[Implemented — v0.2]** Authority to finish the `execute` and `verify` steps comes only from an active claim: those step-finishing writes are fenced by the claim token (`packages/core/src/store.ts:Store.completeStep`), and a stale or expired token is rejected (`stale_token` / `lease_expired`). The third step in `packages/core/src/types.ts:STEPS`, `present`, is neither claimed nor fenced: `Store.recordPresentation` and `Store.acknowledgeTask` take only a task id and an arbitrary actor string, guarded by task state (`verified` / `presented`), not by any token. Within execute and verify, an agent with no active claim on a task has no write authority over that task's lifecycle; the present step trusts its callers (the orchestrator tick, CLI, and API).

1.3 **[Defined — target v0.3]** Authority is scoped and expiring, never ambient. Every grant an agent exercises MUST be derivable from the triple (claim, task scope, pinned role): the claim names who and until when, the task's `scope` names what, and the role names how. A grant ends when the claim ends; a replacement agent receives a fresh claim and grant under current policy, never the old one. Enforcement: store guard (claims already expire; v0.3 adds scope material to the assignment so the harness can enforce it, see §2.5).

## 2. Task-scoped access grants

2.1 **[Implemented — v0.2]** The unit of access scoping is the task's `scope` field, `TaskScopeSchema` in `packages/core/src/types.ts`: `repo`, `branch`, `paths`, `constraints`, `workspace`, `notes` (passthrough for extensions). It is stored on the task row (`scope` column, `packages/core/src/schema.ts`) and versioned with the task spec in `task_revisions`; see task-records.md.

2.2 **[Implemented — v0.2]** The harness provisions one isolated checkout per task at `<workspacesDir>/<taskId>` (`packages/harness/src/workspace.ts:prepareWorkspace`). When `scope.repo` is set it clones that repository on first use and checks out `scope.branch`, or creates `task/<taskId>` from the current HEAD when no branch is named. A directory that is not a working-tree root is deleted and re-cloned. The runner is confined to this directory only by `cwd` (`packages/harness/src/runners/claude.ts:ClaudeRunner.run` passes `cwd: ctx.workspaceDir`).

2.3 **[Implemented — v0.2]** `scope.paths` and `scope.constraints` are presented to the agent in the assignment prompt (`packages/harness/src/prompt.ts:buildPrompt`, the "Scope" section: "Work only inside this scope. Work that falls outside it is a scope mismatch, not an invitation."), and the role boundary is appended to the system prompt (`packages/harness/src/prompt.ts:buildSystemPromptAppend`). **This is prompt-level enforcement only.** Nothing in v0.2 mechanically prevents an agent from editing a path outside `scope.paths` inside its checkout, and the role's `tools.allowed` / `tools.disallowed` and `permissionMode` (`packages/core/src/types.ts:RoleConfigSchema`, applied in `runners/claude.ts`) constrain tools, not paths. The spec records this honestly: path scoping in v0.2 is a runner constraint by instruction, backstopped by review at verify and merge time.

2.4 **[Implemented — v0.2]** The agent cannot widen its own scope. Scope lives in the task spec; changing it requires `Store.reviseTask`, which bumps the revision, retires all active claims, and deletes checkpoints — so a scope change always invalidates in-flight work rather than silently extending it. Enforcement: store guard.

2.5 **[Defined — target v0.3]** The assignment handed to the runtime MUST carry the access grant explicitly (see harness.md): the repo URL, the task branch the agent may commit to, the allowed path globs, and the grant expiry (the claim's `expiresAt`). The harness MUST enforce `paths` mechanically for file-editing tools by denying edits outside the allowed globs (Agent SDK permission hooks), and MUST treat a denied edit as a signal to the agent, not a crash. Enforcement: runner constraint (SDK permission callback in `packages/harness/src/runners/claude.ts`), with the prompt text retained as the explanation layer.

2.6 **[Defined — target v0.3]** Git credentials are part of the grant, not the environment. A worker MUST NOT inherit ambient push credentials broader than its assignment. The harness SHOULD provision per-run credentials (or a local credential helper) that permit push only to the task branch of the scoped repo, per §6. Until that lands, push restraint is a documented human procedure (repository-side branch protection per §7 is the real backstop) and this spec says so. Enforcement: runner constraint plus host-side branch protection.

## 3. Projects and cross-project assignment

3.1 **[Implemented — v0.2]** Every task belongs to exactly one project: the `project` field of `TaskSpecInputSchema` (default `'default'`), stored on the task row. A deployment's own project is `MaopConfigSchema.project` in `packages/core/src/config.ts`.

3.2 **[Implemented — v0.2]** A worker claims within its configured project: `packages/harness/src/worker.ts:Worker.tick` passes `project: this.config.project` to `Store.claimNext` (`packages/core/src/store.ts`), which filters candidates by project. `ClaimRequest.project` remains optional, so an **unregistered** caller that omits it (tests, targeted CLI re-runs) still claims across all projects — but for any worker registered with projects, the membership guard of §3.3 bounds the claim regardless of what the request asserts.

3.3 **[Implemented — v0.3]** A worker's project membership is part of its registration: `Store.upsertWorker` accepts `projects?: string[]` and persists it in `workers.meta` (key `projects`), and the harness always registers its served project — `Worker.run` passes `projects: [this.config.project]` (`packages/harness/src/worker.ts`). The guard runs first inside the `claimNext` transaction, keyed on `agentId`: when a `workers` row exists for `req.agentId` whose meta carries a non-empty `projects` array, a request naming a `project` outside that set is refused outright (`claimNext` returns `null` before scanning candidates), and a request with **no** project is scoped to the registered project(s) — single or several, via `project IN (...)` — never to all projects. The trusted-code boundary is explicit: an `agentId` with **no** `workers` row (tests, trusted CLI code calling the store directly), or a worker registered without projects, keeps the unrestricted v0.2 behavior — the guard binds registered workers, not direct store access. The claim-anything form survives only for explicitly targeted claims: a request carrying `taskId` (the CLI's `--task` path) is not narrowed to the registered projects, though a `project` it names outside the registered set is still refused.

3.4 **[Defined — target v0.3]** Crossing projects is a handoff, not an assignment (guiding principle 4: the receiving project decides). An agent working project A that identifies work needed in project B MUST NOT create a dispatchable task in B. It proposes: the task is created in project B in `intake` state (`Store.createTask` with `hold: true` already parks tasks in intake) with `context` linking the originating task, and an owner in B revises it to dispatchable under B's own priorities and role pins. The proposing agent's grant never extends into B's repositories. Enforcement: orchestrator check — cross-project task creation through the API from an agent actor is forced to `hold`; direct store access is trusted code.

3.5 **[Defined — target v0.3]** Dependencies MAY cross projects (`deps` holds task ids, which are global), and `Store.depsSatisfied` already evaluates them regardless of project. A cross-project dependency grants read access to the dependency's delivery and verification records (the dep summaries in `buildPrompt`), and nothing else. Enforcement: harness (it composes the prompt and simply includes no more than this).

## 4. Verifier independence

4.1 **[Implemented — v0.2]** Verification is a separately claimed step. A delivered task is claimed as the `verify` step by a worker holding the task's `verifyRole` (`Store.claimNext`: `state = 'delivered' AND verify_role IN (...)`), under its own claim, lease, attempt counter (`verifyAttempts`), and fenced completion (`Store.completeVerify`). The verifier's prompt forbids modifying the deliverable (`buildPrompt`, verify section). The default `verifyRole` is `verifier` (`TaskSpecInputSchema`).

4.2 **[Implemented — v0.3]** Through v0.2 the code did not prevent the same agent from verifying its own work: `claimNext` checked role eligibility and the one-active-claim-per-task+step index but never compared the verify claimant's `agentId` against the agent that produced the delivery, so a single worker registered with both roles (the normal single-worker dev setup) routinely claimed both steps of the same task. The spec treated that as a gap; the claim-time guard of §4.3 closes it.

4.3 **[Implemented — v0.3]** Self-verification is forbidden by rule: inside the `claimNext` transaction, a `verify`-step candidate whose latest delivery (`Store.latestDelivery`) has `createdBy` equal to `req.agentId` is **skipped** (`continue`), not granted — and not an error: other candidates in the same scan remain claimable. The comparison is agent identity, not role, and it is agentId-to-agentId by construction: `completeStep` records deliveries with `created_by = actor ?? claim.agentId`, and the worker passes its own `agentId` (`agent:<workerId>`) as the actor (`packages/harness/src/worker.ts:completeStepWithRetry`). When no independent verifier is available, the task waits in `delivered` rather than being self-verified, and the orchestrator's watcher pass surfaces the stall (`packages/orchestrator/src/orchestrator.ts:Orchestrator.tick`): for each `delivered` task it compares the online workers whose registered roles include the task's `verifyRole` against the latest delivery's `createdBy` (`Store.latestDelivery`), and when no such worker exists — or the only ones are the deliverer — it appends a one-time advisory note naming the role and, in the deliverer-only case, that `claimNext` refuses self-verification. That check is role- and identity-aware only: it reads registered roles, worker liveness, and the delivery's creator, not role pins or project membership, so a worker it counts as independent may still be unable to claim for other reasons. The note is advisory and de-duplicated in-process (a restart may repeat it once); correctness never depends on it — the enforcement is the claim-time guard alone. A deployment MAY relax this with the configuration flag `MaopConfigSchema.allowSelfVerify` (default `false`, `packages/core/src/config.ts`), which the worker forwards on every claim as `ClaimRequest.allowSelfVerify`; a claim granted under the waiver carries `selfVerifyWaived: true` in the `claim.created` event data, so the record shows independence was waived. Trusted-code boundary: the waiver rides the request, so a direct store caller can pass `allowSelfVerify` itself; the harness only ever sources it from config. Enforcement: store guard inside the `claimNext` transaction.

4.4 **[Defined — target v0.3]** Verifier independence extends to humans: a decision that waives a failed verification (an "authorized exception" — accepting exceptions is project-defined authority, guiding principle 4) MUST be a recorded decision under §5, never an edit of the verification record. Verification records are append-only (they already are: `verifications` has no update path). Enforcement: store guard (no update statement exists) plus documented human procedure for the exception decision.

## 5. Approval rules

5.1 **[Implemented — v0.2]** Human approvals are `Decision` records (`packages/core/src/types.ts:Decision`, `decisions` table): kind `decision` or `external_action`, a `payload`, and a `payloadHash` (sha256, `packages/core/src/store.ts:payloadHash`) so a material change to the approved action is detectable. The decisions inbox is the pending-decision list (`Store.listDecisions({status:'pending'})`), surfaced by the CLI (`packages/cli/src/commands/decisions.ts`) and dashboard.

5.2 **[Implemented — v0.2]** An agent that needs approval stops: it returns outcome status `awaiting_approval` with an `ApprovalRequest`, and `Store.completeExecute` creates the pending decision and parks the task in `awaiting_approval`. `Store.resolveDecision` records who decided and when; approval resumes the task to `ready` (or `planning` for role-less tasks), denial moves it to `blocked`. Approved decisions attached to the task ride back into the next assignment (`Assignment.approvals`, rendered in `buildPrompt`), so the acting agent can see exactly what was authorized.

5.3 **[Implemented — v0.2]** Presentation is gated by acknowledgment when the task demands it: with `requiresAck` true, `Store.recordPresentation` leaves the task in `presented` until `Store.acknowledgeTask` records the recipient's ack; otherwise it auto-closes to `done`. Enforcement: store guard.

5.4 **[Implemented — v0.2]** External actions carry a `decision_id` column (`external_actions` table; `Store.enqueueExternalAction` accepts `decisionId`), linking the action to the approval that authorized it. **The link is recorded but not yet checked**: nothing in v0.2 verifies that `decisionId` names an approved decision before `Store.claimNextExternalAction` hands the action to a dispatcher.

5.5 **[Defined — target v0.3]** The outbox MUST enforce the approval gate: for action kinds a project lists as approval-required (at minimum `merge` into protected branches per §9, `deploy` per §10, external messages, and spending), `Store.claimNextExternalAction` MUST refuse to dispatch an action whose `decision_id` is null or whose decision is not `approved`, and MUST verify that the decision's `payloadHash` equals the hash of the action's payload — a material change after approval invalidates the approval (guiding principle 10) and requires a new decision. Enforcement: store guard inside the `claimNextExternalAction` transaction.

5.6 **[Defined — target v0.3]** Approval authority is named per project: each project configuration lists the human principals who may resolve decisions, by decision kind. `Store.resolveDecision` MUST reject a `decidedBy` not on that list for the task's project. Until the project-policy record exists, who may approve is a documented human procedure (anyone with CLI/dashboard access can resolve today). Enforcement: store guard once project policy lands; documented human procedure until then.

5.7 **[Defined — target v0.3]** The project-policy record also carries the pinning floor that role-catalog.md §5 and task-records.md §5.2 reference: a boolean `require_pinned_roles`, default `false`, stored per project alongside the approver lists of §5.6. When `true`, a task whose role has **no** pin is held in `tasked` exactly as a stale pin is today, with a one-time note recording that approval with `maop roles pin <name>` is required; claim-time pin enforcement is now implemented (task-records.md §5.2) — `claimNext` already skips a pinned role whose reported version mismatches — and under this flag it additionally refuses claims on unpinned roles. Enforcement: orchestrator routing check (`packages/orchestrator/src/orchestrator.ts:Orchestrator.tick`, extending the existing pin-mismatch hold) plus the store guard of task-records.md §5.2.

## 6. Task-branch discipline

6.1 **[Implemented — v0.2]** Agents commit on task branches without per-commit approval (guiding principle 9). The branch is `scope.branch` when set, else `task/<taskId>`, created from the clone's HEAD (`workspace.ts:prepareWorkspace`; mirrored in the prompt's Scope section). The delivery records the branch and commit in its `ArtifactRef` (`kind: 'git'`, `branch`, `commit`). Nothing mechanically checks that commit out for verification: the verify step's workspace is provisioned by the same `prepareWorkspace` path as execute, reusing the per-task checkout at the task branch tip with no fetch and no checkout of the recorded commit (`packages/harness/src/workspace.ts:prepareWorkspace`); the delivery is rendered into the verify prompt with a prose instruction to read the delivered version from its source (`packages/harness/src/prompt.ts:buildPrompt`). In v0.2, verifying the exact recorded commit is instructed, not mechanized — the verify-claim delivery pinning of task-records.md §4.2 is the v0.3 tightening.

6.2 **[Defined — target v0.3]** The canonical naming convention becomes `maop/<taskId>` (namespaced so repository rules can target `maop/**` as a unit, and so task branches cannot collide with human `task/...` conventions). `prepareWorkspace` and `buildPrompt` change together; existing `task/<taskId>` branches keep working because `scope.branch` always wins. Enforcement: harness (it creates the branch).

6.3 **[Defined — target v0.3]** Push authority is: an agent MAY push only its own task branch (`maop/<taskId>` or the explicit `scope.branch`) to the scoped repo, and MAY open a pull request from it when project permissions allow. An agent MUST NOT push to any other branch, MUST NOT force-push a branch it did not create under the current claim, and MUST NOT push at all when the scope names no repo. Enforcement: runner constraint via the scoped credentials of §2.6 where available; otherwise host-side branch protection (§7) plus the prompt rule — and this spec records that without §2.6, pushes to unprotected branches are restrained only procedurally.

6.4 **[Defined — target v0.3]** One branch per task, concurrent tasks never share one (guiding principle 9: separate branches and checkouts). The planner MUST NOT emit two child tasks with the same `scope.repo` + `scope.branch`; the orchestrator's routing tick MUST hold the second such task in `tasked` with a recorded note until the first reaches a terminal or `verified` state. Enforcement: orchestrator check.

## 7. Branch protection

7.1 **[Defined — target v0.3]** Each project configuration names its protected branches per repository (at minimum the default branch; typically also release branches). A protected branch MUST only change by merge, and only via a human-approved decision: direct pushes, force pushes, and agent-driven bypasses MUST be impossible. MAOP cannot itself make a remote immutable, so enforcement is two-layered and the spec is explicit about which layer does what: (a) host-side branch-protection rules (GitHub/GitLab protected branches: no direct push, no force push, required checks, required review) are the mandatory mechanical layer and a documented human procedure to set up — `maop init` SHOULD print the checklist; (b) inside MAOP, the outbox guard of §5.5 refuses to dispatch any `merge` action targeting a protected branch without an approved decision, which is the store-guard layer.

7.2 **[Defined — target v0.3]** The merge decision payload is normative. A decision authorizing a merge into a protected branch MUST have `kind: 'external_action'` and a payload of exactly:

```json
{
  "action": "merge",
  "repo": "<clone URL>",
  "targetBranch": "<protected branch>",
  "sourceBranch": "maop/<taskId>",
  "sourceCommit": "<full SHA being merged>",
  "taskId": "<taskId>",
  "deliveryId": "<delivery id>",
  "verificationId": "<passing verification id>",
  "checks": [{ "name": "...", "status": "pass" }]
}
```

`sourceCommit` MUST be the exact SHA the verifier verified (the delivery's `ArtifactRef.commit`). Because approval binds to `payloadHash`, any new commit on the branch after approval is a material change: the old approval no longer matches and a fresh decision is required (guiding principle 10). Enforcement: store guard (§5.5 hash check).

7.3 **[Defined — target v0.3]** Changes to the guardrails themselves — role catalog pins, project policy, protected-branch lists, orchestrator configuration — are sensitive changes under guiding principle 9 and MUST be routed through designated human review, never auto-merged. Enforcement: documented human procedure (host-side CODEOWNERS/required reviewers on those paths), recorded here because no MAOP mechanism can enforce review quality.

## 8. Worktree support

8.1 **[Implemented — v0.2]** Isolation is one full clone per task (`<workspacesDir>/<taskId>`, `workspace.ts:prepareWorkspace`). Correct, but O(repo) disk and clone time per task.

8.2 **[Defined — target v0.3]** Same-repo parallel tasks share one object store: the harness keeps a bare mirror clone per repo at `<workspacesDir>/.repos/<hash-of-repo-url>` and provisions each task as `git worktree add <workspacesDir>/<taskId> <branch>` against it. Rules: one worktree per task, never shared between tasks; a task branch is checked out in at most one worktree (git enforces this natively); `prepareWorkspace` fetches the mirror before adding a worktree; a worktree that is not a valid working tree is pruned (`git worktree prune`) and re-added, preserving the v0.2 half-clone recovery behavior; `.maop/` stays per-worktree. Enforcement: harness (`packages/harness/src/workspace.ts`).

8.3 **[Defined — target v0.3]** Parallelism in one repo is governed by the planner contract: child tasks that run concurrently against the same repo MUST declare non-overlapping `scope.paths`, and the planner MUST serialize (via `deps`) any children whose paths overlap or that omit `paths` entirely. The orchestrator MUST validate this when applying a plan (`Store.completeExecute`, `planned` branch): overlapping concurrent children are a plan error that returns the parent to `planning` with a recorded note. Overlap is decided by glob intersection; when in doubt, serialize. Enforcement: orchestrator check at plan application; the path denial of §2.5 is the per-task backstop.

## 9. Merge authority

9.1 **[Defined — target v0.3]** Nobody merges inside a worker run. Merging a verified task's branch is an external action: a record in the outbox (`Store.enqueueExternalAction`) with `kind: 'merge'`, the payload of §7.2, and idempotency key `merge:<repo>:<targetBranch>:<taskId>:<sourceCommit>`. The UNIQUE constraint on `idempotency_key` makes retried enqueues harmless, and the key's `sourceCommit` component means a re-verified new commit is a distinct action. Enforcement: store guard (unique key, already implemented for the outbox generally) plus the dispatch guard of §5.5.

9.2 **[Defined — target v0.3]** Who may cause a merge: the orchestrator enqueues the merge action when a task whose scope targets a protected branch reaches `verified` — agents request merges only by delivering verifiable work, never by running `git merge` or hitting the host API themselves. For protected targets the action waits on an approved decision (§5.5, §7.2): a human approves, the action dispatcher (an orchestrator-side loop draining `claimNextExternalAction`, see execution.md) performs the merge through the host API, and `Store.resolveExternalAction` records `succeeded`/`failed`/`unknown` — `unknown` outcomes MUST be reconciled before any retry (`Store.listUnreconciledActions`, guiding principle 8). For unprotected targets a project MAY configure routine auto-merge, in which case the orchestrator enqueues the action with a system-approved decision recorded as such. Enforcement: orchestrator check (enqueue), store guard (dispatch gate), documented human procedure (the approval itself).

9.3 **[Defined — target v0.3]** The merge action's result (merge commit SHA or failure detail) is written to the external action's `result` and echoed as a task event, so the task record alone answers "did this land, and as what SHA" (the review test in docs/guiding-principles.md). Enforcement: orchestrator dispatcher.

## 10. Deployment

10.1 **[Defined — target v0.3]** Deployment is always an external action and always behind a decision. A deploy MUST be an outbox record with `kind: 'deploy'`, an idempotency key `deploy:<project>:<environment>:<artifactVersion>`, a payload naming the exact artifact version (commit SHA or build id), the target environment, and the task that produced it — and a `decision_id` referencing an approved `external_action` decision whose payload hash matches. No auto-deploy tier exists in this spec: unlike merges, every deploy to every environment requires a human-approved decision until a future revision defines environment-tiered policy. A worker run MUST NOT deploy; a worker that reaches "this needs deploying" returns `awaiting_approval` with the deploy payload as the approval request (`ApprovalRequestSchema`, `kind: 'external_action'`), exactly the flow `Store.completeExecute` already implements for approval requests. Enforcement: store guard (§5.5 dispatch gate), runner constraint (deploy tooling absent from role `tools.allowed`), and the prompt rule in `buildPrompt` ("prepare it, do NOT perform it").

## 11. Enforcement ledger

Summary of where each authority rule is enforced, and which rules are currently procedural. "Procedural" means the record would show a violation after the fact, but no mechanism prevents it.

| Rule | v0.2 | v0.3 target |
| --- | --- | --- |
| Step writes fenced by claim token | store guard (`completeStep`) | unchanged |
| One active claim per task+step | store guard (unique index) | unchanged |
| Workspace isolation per task | harness (`prepareWorkspace`) | harness (worktrees, §8.2) |
| `scope.paths` confinement | prompt only (procedural) | runner constraint (§2.5) |
| Push limited to task branch | procedural + host branch protection | runner credentials (§2.6) + host |
| Project-filtered claiming | store filter, worker-asserted | store guard on registration (§3.3) — **shipped**; unregistered/direct store callers stay unrestricted |
| Cross-project proposals land in intake | — | orchestrator check (§3.4) |
| Verify claimed separately | store guard (`claimNext`) | unchanged |
| No self-verification | **not enforced** | store guard (§4.3) — **shipped**; waivable via `allowSelfVerify`, waiver recorded on `claim.created` |
| Approval resumes/blocks task | store guard (`resolveDecision`) | unchanged |
| `requiresAck` presentation gate | store guard (`recordPresentation`) | unchanged |
| Outbox idempotency | store guard (unique key) | unchanged |
| Actions dispatched only with approved decision | **recorded, not enforced** | store guard (§5.5) |
| Payload-hash rebind on material change | hash recorded | store guard compares (§5.5, §7.2) |
| Protected branches immutable to agents | host-side (procedural to set up) | host-side + dispatch gate (§7.1) |
| Who may approve | procedural | store guard per project policy (§5.6) |
| Unpinned roles dispatchable | unrestricted (role-catalog.md §5) | held when `require_pinned_roles` (§5.7) |
| Merge/deploy never inside a worker run | prompt + role tools | + enqueue-only path (§9, §10) |

## 12. Open questions

1. Should `allowSelfVerify` (§4.3) exist at all, or should single-agent deployments instead route verification to a human via the decisions inbox?
2. Granularity of §5.6 approver lists: per decision kind, per repository, or per protected branch? (Per-branch mirrors host CODEOWNERS but duplicates state MAOP does not own.)
3. Whether §2.6 scoped push credentials are worth the per-host integration cost, or whether host-side protection of `maop/**` namespaces plus audit is the stable end state.
