# MAOP Architecture

MAOP (Multi-Agent Orchestration Platform) implements the [guiding principles](guiding-principles.md) for asynchronous agent work: written handoffs, durable shared records, scoped authority, separate delivery/verification/presentation, idempotent retries, and human approval only where it is reserved.

Design stance: **passive human observation, active machine coordination.** Humans watch a dashboard; the system only escalates when a decision or approval is genuinely theirs.

## Components

```
packages/
  core          Shared task records: SQLite store, types, claims, events, checkpoints
  catalog       Role catalog: versioned role configs, skills & MCP references
  orchestrator  Dispatcher, watcher loops, approval routing, HTTP API + SSE
  harness       Worker harness: claim → load role → run → report outcome
  dashboard     Control dashboard (static HTML/JS served by the orchestrator)
  cli           `maop` CLI: init, task, worker, orchestrator, demo
```

All coordination goes through the shared record (SQLite, WAL mode). The orchestrator and workers never talk to each other directly; they read and write task records. This is what makes work resumable, auditable, and portable across runtimes (Principles 1–3).

## The shared record (`@maop/core`)

One SQLite database (default `.maop/maop.db`) holds:

| Table | Purpose | Principle |
| --- | --- | --- |
| `tasks` | Current state of every task: outcome, owner, role, acceptance criteria, scope, deps, attempts | 1, 4 |
| `task_revisions` | Immutable spec snapshot per revision; reruns create revisions | 8 |
| `claims` | Atomic step claims with lease expiry and fencing tokens | 8 |
| `events` | Append-only audit log of everything that happened | 3 |
| `deliveries` | Delivered artifact versions + checks + unresolved items | 7 |
| `verifications` | Criterion-level verification evidence, separate from delivery | 7 |
| `decisions` | Approval/decision requests routed to humans, with payload hash | 10 |
| `checkpoints` | Resumable progress saved under a current claim | 8 |
| `workers` | Worker registry + heartbeats | 2 |
| `external_actions` | Outbox for side-effectful actions: idempotency keys + reconciliation states | 8, 10 |
| `role_pins` | Approved role config versions (content hashes) | 5 |
| `runs` | One row per finished agent run: role + version, model, runner, tokens, cost, duration, transition | 3, 5 |

### Task lifecycle

```
intake → tasked → (planning) → ready → executing → delivered → verifying
      → verified → presented → done
               ↘ blocked / awaiting_approval / failed / canceled / superseded
```

- **intake**: missing title/outcome/owner — stays here until clarified (a task with all three starts in `tasked`).
- **tasked → ready**: dispatcher validates role against the catalog and checks deps. Missing role or multi-discipline work routes to the `planner` role instead.
- **executing / verifying**: a worker holds an active claim for the `execute` or `verify` step.
- **delivered ≠ verified ≠ presented**: three separate recorded events; verification is performed by a *different* role (default `verifier`) against the acceptance criteria.
- Terminal: `done`, `failed` (with recorded reason), `canceled`, `superseded`. Every task can stop (Principle 11); `max_attempts` bounds retries.

### Claims, leases, fencing (Principle 8)

A worker claims a step inside a single SQLite transaction: task must be in an eligible state and have no active claim for that step+attempt (enforced by a partial unique index). The claim carries a **token**; every subsequent write for that step (checkpoint, delivery, outcome) must present a token that is still active and unexpired — late writes from a worker whose lease lapsed are rejected. A reaper loop in the orchestrator expires stale claims, preserves the checkpoint, and requeues the step; the replacement worker gets a fresh claim and resumes from the checkpoint (portability test, Worker Harness Contract).

### External actions

Side effects that may have happened even when the process died (sending a message, spending money) go through the `external_actions` outbox: insert with idempotency key → mark `in_flight` → perform → record result. An action found `in_flight` on recovery is **reconciled, not repeated**; if its outcome stays unknown it is surfaced on the dashboard. Actions of reserved kinds require an approved `decision` whose payload hash still matches — a material change invalidates the approval (Principle 10).

## Role catalog (`@maop/catalog`)

A role is a directory: `catalog/roles/<name>/role.yaml` + `instructions.md`.

```yaml
name: implementer
description: Implements code changes on a task branch
owns: [code-changes]
contributes: [tests]
hands_off: [verification, deployment]
model: claude-sonnet-5-5
max_turns: 80
timeout_minutes: 30
verify_role: verifier
tools:
  allowed: [Read, Edit, Write, Bash, Grep, Glob]
skills:
  - name: test-driven-development
    source: https://github.com/obra/superpowers
    pin: <commit-sha>
mcp: []
```

The role **version is the content hash** of the directory; `role_pins` records which version is approved for dispatch (`maop roles pin <name>`). A pinned role whose on-disk version drifts from its pin is not dispatched until re-approved; an unpinned role is unrestricted. An assignment references `role@version`, so the shared record always says exactly which configuration acted (Principle 5). Skills and MCP servers are referenced by pinned source, discovered from curated catalogs (VoltAgent/awesome-agent-skills, awesomeskill.ai) via `maop catalog`.

## Orchestrator (`@maop/orchestrator`)

Single process, several short-interval loops over the shared record (Principle 2 — a watcher, not a message bus):

1. **Intake/validation** — tasks missing outcome/owner/criteria stay in intake with a recorded reason.
2. **Routing/dispatch** (the routing table from the principles doc): valid role + met deps → `ready`; a pinned role whose on-disk version no longer matches its approved pin → hold in `tasked` with an advisory note until re-approved via `maop roles pin`; missing role / cross-discipline → re-route to `planner`; no eligible worker → record capability blocker, keep queued; decision needed → create a `decision` and hold.
3. **Lease reaper** — expire stale claims, requeue with checkpoint preserved.
4. **Lifecycle advancement** — delivered → spawn verify step; verified → present (record delivery to recipient, auto-ack unless the task requires human ack); verification failed → requeue for revision or `failed` after `max_attempts`.
5. **Approval routing** — pending decisions surface on the dashboard; approval resumes the held step; denial records the reason.

It also serves the HTTP API (`hono`), SSE event stream, and the dashboard.

### Worker pool (v0.3)

With `pool.enabled` in `maop.config.json`, MAOP manages its own workers: the orchestrator starts with **zero** workers and brings them online as the shared record's demand requires. The project defines the limits (`maxWorkers`, `runner`, `roles`, `idleStopMs`, `pollMs`); the pool operates within them. Releasing a PRD (`maop intake <file> --dispatch`) is all a human does — a draft saved without `--dispatch` parks in `intake` and starts nothing.

Each pool tick (its own interval beside the routing loop):

- **Demand** comes from `Store.demandSummary`: how many execute claims (`planning`/`ready` tasks with deps and `run_after` satisfied, no active claim) and verify claims (`delivered` tasks, no active claim) `claimNext` could hand out right now, which roles they would run as, and who delivered each verify-claimable task.
- **Spawn policy** (pure, exported as `decidePoolAction`): spawn at most one worker per tick while under `maxWorkers`, when a claimable job has no idle worker that could take it under the claim-time rules (role, pinned version, project, no self-verification; the pool and `claimNext` share `claimEligibility`) and a newly started worker could; a worker holding a claim is not capacity. That covers verification too, since a job's deliverer is never eligible to verify it; `claimNext` refuses self-verification, so only a new worker can unblock that. This is how a delivery is always checked by a *different* worker than the one that made it.
- **The pool serves every active project** in the project registry (`store.projects`, schema v5): demand is read across projects and each spawned worker gets `--projects @active` and re-reads the active projects on every poll, so the project-membership guard bounds its claims to the current set — a project added later is served by running workers, an archived one is dropped. Releasing a PRD into a project pins the base it starts from (`scope.baseBranch` + `scope.baseCommit`, the repository's committed HEAD) on the root task. See [spec/projects.md](spec/projects.md).
- **Spawned workers are ordinary harness processes** (`tsx packages/harness/src/main.ts --id pool-<n>-<hex4> --roles … --projects @active --runner … --poll … --idle-exit …`, cwd = the project root; the random hex suffix makes the id unique per spawn, so an orphan of a killed orchestrator never collides with a new worker's registration) polling the same shared record. A worker that plans one job can implement another; roles load per assignment from the catalog.
- **Idle stop is the worker's own decision** (`--idle-exit`): the pool never signals a possibly-busy worker. On orchestrator shutdown the pool's async `stop()` SIGTERMs its children (the first signal lets a worker finish its current attempt and exit 0), waits up to a grace period (default 10s) for them to drain, then SIGKILLs stragglers; the lease reaper requeues anything a killed worker left behind, resuming from a saved checkpoint.
- **Blockers are recorded, not swallowed**: a configured runner that is unavailable (no `ANTHROPIC_API_KEY`/`claude` binary, no `herder` on PATH), a missing `tsx` binary, or three consecutive worker crashes within 10s of spawn each append a `pool.blocked` audit row (with a stderr tail for crashes) and pause spawning. A crash block recovers by probing: after a 60s cooldown the pool retries one probe worker — a probe surviving 10s clears the block, a crashed probe doubles the cooldown (capped at 15 min) — while runner/tsx blocks last until restart; a failed spawn (e.g. tsx vanished) counts as a crash rather than lingering as phantom capacity. Every spawn and exit is likewise audited (`pool.worker.started` / `pool.worker.stopped`, global rows with `task_id` null).
- **Observability**: `GET /api/pool` returns the pool status (managed workers, cap, runner, blocked reason and kind, next probe time), and the dashboard's Workers view shows the pool panel and tags pool-managed workers.

POSIX only in v0.3 (workers spawn via `node_modules/.bin/tsx`; Windows would need the `.cmd` shim). `maop demo --pool` is the end-to-end proof: one released PRD against an empty pool, planner started automatically, parallel fan-out, independent verification, zero hand-started workers; it fails unless the record shows the parallel execution and every worker exiting on its own. Work no worker configuration can take is not spawned for; the dashboard's pool panel says what is missing. `maop demo --live` applies the same criteria to a small PRD (`examples/live-demo-prd.md`) run by real `claude` agents.

## Worker harness (`@maop/harness`)

Pull-based. A worker declares which roles it can run and polls for eligible steps (its own short-interval watcher). Per assignment it follows the harness contract:

1. **Claim** the step atomically (records agent id, role version, token, expiry).
2. **Readiness** — load role config, task brief, checkpoint, authorized context. Missing capability → record blocker, release claim. Out of role boundary → `scope_mismatch`, return for routing.
3. **Run** via a pluggable runner:
   - `claude` runner — Claude Code headless in an isolated workspace (git worktree / task branch for coding tasks, per Principle 9), with the role's instructions as system prompt, tool allowlist, model, max-turns and timeout from the role config.
   - `mock` runner — deterministic, for tests and the demo.
4. **Outcome** — structured: `delivered | blocked | awaiting_approval | scope_mismatch | failed`, with artifact version (e.g. commit SHA), checks, evidence, unresolved items, checkpoint, and usage (tokens, cost, model, runner). Written under the claim token; the store records a `runs` row from it.

Workers send heartbeats; a dead worker's claim simply expires, and the reaper requeues the step with its checkpoint preserved. Fleet supervision is the orchestrator's worker pool when `pool.enabled` (see above); for hand-run fleets a process supervisor works too — see `docs/herder.md`.

## Control dashboard (`@maop/dashboard`)

Functional, not flashy: server-rendered static page + SSE.

- **Board** — tasks by state, with owner, role, attempt, age.
- **Task detail** — spec, revisions, claims, event timeline, deliveries with checks, verification evidence.
- **Decision inbox** — the *only* place human action is required: pending approvals/decisions with approve/deny and a note field. Everything else is passive observation.
- **Workers** — registry, heartbeats, current claims.
- **Roles** — catalog contents, pinned versions.
- **Metrics** — totals drilled All projects → Project → PRD over one time range (24h / 7d / 30d / all / custom), with cost/token coverage and the retention notice; role stats and recent runs below (see *Metrics surfaces*).

## Telemetry & retention

### Runs

Every finished agent run leaves one row in `runs` — not only clean completions. A run finishes by completing its step, by being fenced off as **stale** (its write arrived after the lease lapsed), by being **released** (the worker handed the claim back), or by **expiring** (the reaper requeued it). Every row records who/what/when/how-long: the role and role version that acted, duration, the outcome status, and the lifecycle transition it produced. Usage details — model, runner, token counts, cost, turns — are present only on completed and stale rows, where an outcome was actually written; released and expired runs carry no outcome, so those columns are NULL.

Stale, released, and expired runs are recorded on purpose: lost work is still lost time and spend, and a role that keeps timing out or losing its lease is a tuning signal (shorter steps, longer leases, a different model) that would be invisible if only successes were kept. For released and expired runs that signal is a count and duration, not a dollar figure — their cost columns are empty.

### Metrics surfaces

- `roleStats()` (`@maop/core`) — per role@version: run counts by outcome, verify pass/fail, token and cost totals, average duration, cost per delivered task.
- `taskCost(taskId)` (`@maop/core`) — cost/token rollup for one task and its planner-created subtree.
- `GET /api/metrics` — the same aggregates over HTTP, feeding the dashboard.
- `maop report` — the CLI view of the above.
- `scopedMetrics(store, { from, to, project, prdId })` (`@maop/core` `metrics.ts`) — the owner's drill-down, **All projects → Project → PRD**, for one time range. Served as `GET /api/metrics/scoped?from&to&project&prd`, printed by `maop metrics [--project] [--prd] [--range 24h|7d|30d|all | --from --to] [--json]`, and shown by the dashboard Metrics view (`#metrics?project=…&prd=…&range=7d`). The CLI's `--json` and the API return the identical object for the same inputs. Semantics:
  - **Range** is half-open `[from, to)`, either bound optional (unbounded = all time). Bounds are normalized to ISO-UTC (`new Date(x).toISOString()`) before the lexical comparison with stored `created_at`, as `/api/metrics ?since` does; an unparseable or inverted range is a 400.
  - **A task counts when its own `created_at` is in range. Runs** (runtime = Σ `duration_ms`, cost, input/output tokens) **and verifications** (pass/fail by verdict) **count by their own `created_at`**, attributed to the task they belong to — a PRD created last month shows the runs it had this week.
  - **Every task lands in exactly one bucket**: its own project (`tasks.project`; children inherit it), and inside the project either the PRD tree it reaches through same-project parent links — a root is a PRD when it grew children, is planning, or was intaken from a document, the dashboard's PRD rule — or the project's **"tasks outside any PRD"** bucket (standalone root tasks, orphans).
  - So a **PRD** total is its root plus every descendant, each once; a **project** total is the sum of its PRDs plus its loose bucket; **All** is the sum of every registered project, archived ones included (flagged `archived`). At every level the totals are the sum of the breakdown rows.
  - **Breakdown one level down**: All → every project (zero rows included); Project → each PRD with activity in range (newest first) + the loose bucket when non-empty; PRD → the PRD's own task ("self": its planning, assembly and verification runs) + each direct child subtree with activity in range.
  - **Coverage**: `runs.total` counts every run; `costRecorded` / `tokensRecorded` count the runs whose usage was recorded (released and expired runs carry none), so the UI says "cost recorded for 12 of 15 runs" instead of implying a complete dollar figure.
  - **Retention notice**: `retention.limited` is true when the range starts before (or is unbounded and there is) a cutoff for any project in scope — the per-project watermark setting `purgedBefore:<projectId>` written by cleanup, or the latest global `purge` event's `data.cutoff`. The CLI and dashboard then print `retention.message`, e.g. "Detail before Nov 1, 2026 was cleaned up; totals for this range may be incomplete."

### The role-version feedback loop

Role versions are content hashes and dispatch is pinned (`role_pins`), so an edited role is a *new* version — and `roleStats` keys on role@version. Pin a revised role, let it work, and compare its delivered rate, verify pass rate, and cost per delivered task against the prior version before keeping it. This closes the self-improvement loop the guiding principles call for (Principle 5): the shared record already says exactly which configuration acted; run telemetry now says how well it did.

### Retention and purge

Nothing is deleted without the owner asking for it: either by running a cleanup, or by setting retention days. Task history — events, deliveries, verifications, runs — accumulates until then. `Store.purge` is the one deletion path for records (`maop purge`, `maop cleanup`, the dashboard Storage view, and the retention loop all end there):

- It deletes only tasks in terminal states (`done`, `canceled`, `superseded` by default; `failed` only when asked for explicitly) whose last update is older than the given cutoff, together with all their dependent rows (revisions, claims, events, deliveries, verifications, checkpoints, runs, decisions, external actions).
- It refuses to orphan live work: a task with a pending decision, an unresolved external action, a child that is not itself purgeable, a surviving task depending on it, or a surviving result linking its delivery is skipped — and a skipped task in turn rescues its own parents, dependencies and linked deliveries. The eligibility is one computation (`core/src/purge.ts`) shared by dry run, purge, cleanup preview and apply.
- It can be limited to one project, and each real purge advances that project's watermark setting `purgedBefore:<projectId>` (an ISO cutoff: history before it may be incomplete; metrics read it to warn).
- A dry run computes the identical result (task ids, per-table counts, skip reasons) with zero writes; run one first.
- A real purge appends a single global `purge` event recording what was removed, so even the deletion is audited.

### Cleanup, storage and retention

`core/src/cleanup.ts` previews, per project and age bucket, what can go: terminal task records (with every skip reason), stale worker entries (offline, past an age, no active claim) and reclaimable workspace directories (sizes in bytes), plus the database size (file + WAL) and workspace sizes per project. Apply recomputes everything — it never trusts a preview — and records one `cleanup` event. A workspace is reclaimable only if its task is gone or finished and every branch tip, HEAD and delivery commit it holds is already in the project repository or the project's MAOP hub (`<workspacesDir>/_hub/<projectId>.git`); `_`-prefixed directories and project checkouts are never touched. Retention (`maop cleanup retention`, dashboard Storage view) is off unless days are set globally or per project (the project value wins); the orchestrator applies it at start and hourly, archived projects included. Surfaces: `maop cleanup [--project p] [--older-than 30d] [--workers] [--workspaces] [--yes] [--vacuum] [--json]`, `maop cleanup retention`, `maop cleanup sizes`; `GET /api/cleanup/preview`, `POST /api/cleanup/apply`, `GET/PUT /api/retention`, `GET /api/storage`. The normative rules are in [execution.md §7](spec/execution.md).

### Active-by-default views

The dashboard keeps current work in front: the Board and the attention list show non-terminal tasks plus anything finished in the last 24 hours, and leave out archived projects (`/api/board`, `/api/attention`; `?history=1` shows everything, `?includeArchived=1` adds archived projects' current work). The Board's "Show history" and the Workers view's "Show offline (N)" toggles are remembered per browser and reflected in the address (`#board/history`, `#workers/offline`). Archiving deletes nothing.

## What's deliberately out (v0.3)

- No distributed store: SQLite + one orchestrator. The contracts (claims, fencing, outbox) are the part that must be right; swapping in Postgres later changes the store, not the contracts.
- No auth on the API: bind to localhost; front with your own proxy if exposed.
- Cross-project federation, per-project authority policies, and richer planning are specified in [docs/spec/](spec/README.md) — the blocks marked **[Defined]** there are the implementation roadmap.
