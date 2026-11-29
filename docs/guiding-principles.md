# Guiding Principles for Asynchronous Agent Work

**Version 0.4 · November 29, 2026**

Agents work independently and coordinate through written handoffs. Work across tasks and projects is asynchronous. The system carries assignments, results, and evidence. Humans set direction, resolve decisions reserved for them, and authorize consequential actions. Agents can make and commit code changes within their assigned scope.

## Guiding principles

1. **The handoff is the unit of collaboration.** A written task defines the desired outcome, owner, scope, constraints, dependencies, source references, and acceptance criteria. A written result identifies what was produced, the exact version, what was checked and how, and what remains unresolved. Questions that require action become written requests, proposed follow-up tasks, or escalations with a recipient and a clear outcome.

2. **Work is asynchronous by default.** A watcher surfaces new and unblocked tasks on a short interval. The shared record holds progress so another agent can resume when a worker stops or fails. Eligibility comes from recorded prerequisites and current task state. Notices can arrive late, out of order, or more than once.

3. **Anything future work depends on goes in the shared record.** Preserve decisions, constraints, assumptions, findings, and approvals where authorized agents can find them. Record their source, version, scope, and status. Distinguish proposals from approved decisions and record what a change supersedes. Route conflicts to the accountable owner. Cross-project handoffs link to authoritative records and grant access to the material the recipient needs.

4. **Every task has an owner, and authority has a scope.** One owner is accountable for the task. Different agents can execute, verify, and present it. Projects define who can assign work, change scope, accept exceptions, approve actions, merge, and deploy. The receiving project decides whether to accept proposed cross-project work under its own priorities and permissions.

5. **Specialization comes from the assignment.** An executable assignment references an approved version in the shared role catalog. Each role defines what it owns, where it can contribute, and what it hands off. Its configuration declares the instructions, workflows, capabilities, skills, tools, approved MCP connector references, and context it needs. Any eligible agent can take on that role by loading the configuration and the relevant shared records. The project grants access within the intersection of role requirements, assignment scope, and current project policy. The grant expires or is revoked when the assignment ends. The shared record identifies the agent that acted, the configuration and source versions it used, and the authority it exercised. A replacement agent can reconstruct the work from those records and saved progress.

6. **Planning resolves ambiguity and dispatch enforces assignments.** The dispatcher validates and routes work against the approved role catalog and project policy. A planning role clarifies or decomposes work within the existing mandate and requests bounded, written input from specialists when needed. The plan identifies child outcomes, owners, acceptance criteria, and dependencies. Changes to the parent outcome or acceptance criteria, permissions, or budget require a recorded decision from the authorized project owner. A worker that discovers a boundary mismatch records it and hands off the affected work.

7. **Delivery, verification, and presentation are separate events.** Receivers read the referenced source and confirm it matches the task revision before acting. Verification checks the delivered version against the acceptance criteria and records the evidence. Projects define when automated checks, independent review, or human review are required. Presentation records delivery to the intended recipient. Acknowledgment is recorded when the task requires it.

8. **Retries preserve progress and avoid duplicate effects.** Give each task revision and processing step a stable identity. Claim steps atomically and accept one result per step. Reject late writes from workers whose claims are no longer current. Reuse saved results on retry. An intentional rerun creates a new revision and preserves prior history. When an external action may have succeeded, reconcile its outcome before repeating it. If the outcome stays unknown, follow the project's retry or escalation policy.

9. **Agents can commit code within an authorized task.** Agents can make and commit changes in the assigned repository on a task branch without per-commit human approval. Give concurrent tasks separate branches and checkouts. Agents can push their task branches and open pull requests when project permissions allow. Record the commit SHA and checks in the handoff. Protect shared branches against direct pushes, force pushes, and agent bypasses. Require the configured checks and reviews on the version being merged. Projects can allow routine auto-merge and require designated human review for sensitive changes such as permissions, production configuration, or the guardrails themselves. Merge and deployment follow their respective project controls.

10. **Humans approve consequential actions reserved for them.** External messages sent on a person's behalf and spending require explicit human approval. Record the specific action and version approved, who approved it, and the execution outcome. A material change to the action or version requires renewed approval. The system routes the decision to the human and resumes eligible work once it is recorded.

11. **Every task has a way to stop.** Bound retries and follow-on work. A task can finish successfully, fail with a recorded reason, be canceled, or be superseded. Blocked work records what is needed, who can unblock it, and when to revisit or escalate it. Cancellation or supersession prevents pending steps from starting and triggers reconciliation of actions already in flight.

## Generic task lifecycle

The starting point is **Tasked**. The intended outcome, accountable owner, and acceptance criteria are recorded. Requests missing any of these stay in intake until clarified. A Tasked item can still need a role or a plan before a worker can claim it.

### Route the assignment

| What the dispatcher finds | How work advances |
| --- | --- |
| Clear scope, a valid role, and an eligible worker | Dispatch directly. Enforce the role's boundaries when assigning work and granting tool access. |
| A missing role, work spanning multiple disciplines, or a role boundary that conflicts with the assignment | Assign the planning role. The planner may request time-bounded specialist input as written tasks and propose child assignments within the existing mandate. The dispatcher validates each assignment and releases it when its dependencies are met. |
| A valid assignment with no eligible runtime currently available | Record the capability or availability blocker. Keep the assignment queued or escalate under project policy. |
| A decision is needed about the parent outcome, acceptance criteria, permissions, or budget | Send the authorized owner a written decision request and wait for the decision before releasing the affected work. |
| A scope mismatch discovered during readiness or execution | Preserve the original assignment and saved progress. Pause the affected step and route it to planning or to the role responsible for a clear handoff. Other authorized work can continue independently. |

Record the routing decision and rationale, selected role and configuration version, plan revisions, linked child assignments and dependencies, and any decisions or approvals. Child tasks carry their own acceptance criteria and deliver their own evidence. The designated verifier uses those results to check the parent against its own criteria before closure.

### Execute the assignment

| Step | What the agent does | What the shared record captures |
| --- | --- | --- |
| **1. Claim the work** | Read the current task revision and the assigned role's requirements. Claim the next eligible step if the agent meets those requirements. Respect existing claims and reuse completed results. | Task revision, step, agent identity, role configuration version, claim token, and expiry. |
| **2. Load the role and confirm readiness** | Load the assigned configuration, task brief, authorized shared knowledge, and saved progress. Confirm the desired outcome, scope, criteria, prerequisites, and current authority. If a required capability, source, or permission is missing, record the blocker and release the claim. If the work falls outside the role boundary, record the mismatch and return the affected step for routing. | Configuration and source versions used, prerequisite status, granted scope, and any blocker with its owner and next action. |
| **3. Do the work** | Carry out the task within its scope. Save progress where another agent could resume. If an action needs approval, prepare the specific action and pause that step until the decision is recorded. If a scope mismatch emerges, save progress and return the affected step for routing. | Checkpoints, actions taken, decisions made within scope, approval requests, and the evidence behind any scope mismatch. |
| **4. Check and deliver** | Check the result against the criteria. Record each pass, failure, and unchecked item. Publish a specific version for the designated verifier. If no deliverable is available, record the failure or blocker. | **Delivered**, with the artifact version, checks, evidence, and unresolved items. |
| **5. Verify** | Read the delivered version from its source and confirm it belongs to the current task revision. Check it against the criteria. Send failed checks back to the owner with evidence for revision or an authorized exception. Check revised results against their new versions. | **Verified**, with criterion-level evidence and any approved exceptions, or a failed verification with the next action. |
| **6. Present** | Give the recipient the verified outcome, supporting evidence, unresolved items, and any decision they own. Apply the project's delivery and acknowledgment rules. | **Presented**, with recipient, result version, delivery evidence, and any decision requested. |
| **7. Close or hand off** | Close once the task's required outcomes and handoffs are complete. Carry out any further authorized action required by the task and record its outcome. Propose linked tasks for work outside the scope. | Final disposition, outstanding decisions or linked work, and findings future tasks need. |

**Milestones and current state.** Tasked, Delivered, Verified, and Presented record what has been established. A task can be Delivered and awaiting verification, or Presented and awaiting a decision. Approval can occur wherever the next action requires it. Closure means the task's own completion conditions have been met.

**Execution rule for every step.** Read current state, claim the step, act within authority, persist the outcome, then make the next step eligible. Before starting a new action, check that the task revision and claim are still current. Resume from durable progress and reconcile uncertain external outcomes before retrying.

## Worker harness contract

The orchestrator routes work, checks dependencies and project policy, and issues an authorized assignment. The harness runs that assignment on an eligible worker and returns a structured outcome. The same contract applies across models and runtimes.

| Part of the contract | What the harness must support |
| --- | --- |
| **Assignment input** | Accept a task ID and revision, step and claim, approved role version, authorized context references, saved checkpoint, scoped access, and execution limits. |
| **Execution** | Load the role's instructions and skills, prepare the workspace, and expose the permitted tools. Enforce the granted scope during execution. A coding assignment can provide an isolated checkout and authority to commit on its task branch. |
| **Outcome** | Return a structured status such as delivered, blocked, awaiting approval, scope mismatch, or failed. Include artifact versions, checks and evidence, unresolved items, and any checkpoint or decision request needed by the next worker. The orchestrator uses this outcome to advance or reroute the task. |
| **Recovery** | Stop starting actions when canceled or when the claim or access grant expires. Save resumable progress to the shared record under a current claim. Flag external actions with uncertain outcomes for reconciliation before retry. A replacement receives a fresh claim and access grant under current policy. |

A worker that encounters work outside its assigned role returns a scope mismatch with the saved progress and the decision or capability needed. The orchestrator routes that work to planning or to the responsible role. The original assignment retains its scope.

**Portability test.** Stop a worker after it saves a checkpoint. Resume the same task revision and step on a different eligible runtime using the pinned role, current permissions, and the shared record. The replacement should explain prior decisions, pick up from the checkpoint, reuse completed results, and deliver evidence the verifier can use.

## Details, defined

Each of these is now resolved by a normative document in [docs/spec/](spec/README.md). The
spec marks every requirement **[Implemented]** (the code does it today) or **[Defined]**
(decided design awaiting implementation), so intent and behavior are never conflated.

- **Task and result records** → [spec/task-records.md](spec/task-records.md). Required fields, source and evidence references, versioning, and how routing decisions, plans, and child assignments are linked.
- **State transitions** → [spec/state-machine.md](spec/state-machine.md). Intake and routing, planning and scope mismatch, eligibility, blocker and escalation rules, verification failures, revisions, and terminal outcomes.
- **Role catalog** → [spec/role-catalog.md](spec/role-catalog.md). How roles declare ownership, contributions, handoffs, and required capabilities. How configurations are approved and pinned, and how workers qualify or resume.
- **Project authority** → [spec/authority.md](spec/authority.md). Task-scoped access grants, assignments across projects, verifier independence, approval rules, branch protection, merge, and deployment.
- **Harness interface** → [spec/harness.md](spec/harness.md). The assignment and outcome schemas, portable checkpoints, and how runtimes signal cancellation and expiry.
- **Execution and delivery** → [spec/execution.md](spec/execution.md). Claim expiry and recovery, idempotency, external action reconciliation, and evidence of delivery or acknowledgment.

**Review test.** Can a different eligible agent pick up the task tomorrow, explain why it was assigned or rerouted, load the assigned role, see what has already been decided and verified, and take the next authorized step using the shared record alone?
