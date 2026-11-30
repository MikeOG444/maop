# MAOP specification

The normative contract behind [docs/guiding-principles.md](../guiding-principles.md). The
principles say *why*; these documents say *exactly what* — field by field, transition by
transition — so an implementer, a harness author, or a reviewer can check behavior against
a sentence rather than a vibe.

Requirement language is RFC-2119 (MUST/SHOULD/MAY). Every requirement carries one of two
status markers, and the distinction is load-bearing:

- **[Implemented — v0.2]** / **[Implemented — v0.3]** — the code does this today; the tag
  names the release that shipped the behavior, and the text names the real schema, table,
  or function. If the code and the spec disagree, one of them has a bug worth filing.
- **[Defined — target v0.3]** / **[Defined — target v0.4]** — a design decision made ahead
  of implementation; the tag names the release it targets. Decided, not speculative; marked
  honestly so nobody mistakes intent for behavior.

## The documents

| Document | Defines |
|---|---|
| [task-records.md](task-records.md) | The task record and its results: required fields, source and evidence references, revisioning, and how routing decisions, plans, and child assignments stay linked and reconstructable. |
| [state-machine.md](state-machine.md) | Every state and every legal transition — trigger, actor, guards, emitted events: intake and routing, planning and scope mismatch, claim eligibility, blockers and escalation, verification failures, revisions, terminal outcomes. |
| [role-catalog.md](role-catalog.md) | How roles declare ownership, contributions, handoffs, and capabilities; content-hash versioning, pin approval, skill pinning and vendoring; how workers qualify and resume. |
| [authority.md](authority.md) | Task-scoped access, cross-project assignment, verifier independence, approval rules, branch protection, worktrees, merge, and deployment — with an honest account of which rules are enforced by code and which are procedural today. |
| [harness.md](harness.md) | The worker-harness contract: assignment and outcome schemas, the two reporting channels, portable checkpoints, cancellation and lease-expiry semantics, and the conformance checklist a new runner must pass. |
| [execution.md](execution.md) | Claim expiry and recovery, attempt accounting, idempotency and fencing, external-action reconciliation, evidence of delivery and acknowledgment, and the retention/purge contract. |
| [projects.md](projects.md) | The project registry: setup rules (open, clone, create — previewed, never overwriting), the Projects folder and default project, relink and archive, the release target the owner sees and the base (`scope.baseBranch` + `scope.baseCommit`) a release pins, and which projects the pool serves. |
| [pool.md](pool.md) | The worker pool: the demand signal and its deliberate overcounting, the spawn policy and verify-independence rule, capacity accounting, worker lifecycle (idle exit, graceful shutdown, crash backoff), audit events, the trusted spawn boundary, and failure surfacing. |

Reading order for newcomers: task-records → state-machine → execution, then the others
as your work demands. Each document cross-references the siblings where their contracts meet.

## Changing the spec

A change to **[Implemented]** text must point at the code it re-describes. A new
**[Defined]** rule must name where it will be enforced — store guard, orchestrator check,
runner constraint, or documented human procedure — because authority nothing enforces is
a wish. Keep the markers truthful: relabeling [Defined] as [Implemented] without code is
the one unforgivable edit.
