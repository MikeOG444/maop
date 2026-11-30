# Worker Pool

This document is the normative specification for the MAOP worker pool: how the orchestrator, starting from zero workers, decides that the shared record has claimable demand, spawns harness workers within the project's configured limits, ensures an independent verifier exists, replaces crashed workers, and surfaces every blocker on the record. It makes the v0.3 outcome "the project defines the roles and limits; MAOP manages the workers within them" precise. The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be interpreted as in RFC 2119. Requirement blocks are marked **[Implemented — v0.3]** when the current code satisfies them, or **[Defined — target v0.4]** when they specify behavior ahead of implementation. Sibling specs: harness.md (the worker the pool spawns), role-catalog.md (worker qualification), execution.md (lease recovery for workers that die), state-machine.md (the states the demand signal reads), authority.md (verifier independence).

**Scope.** The pool manages worker *processes*, nothing else. It never assigns work: assignment remains exclusively `Store.claimNext`'s job, with all of its guards (role eligibility, role pins, project membership, no self-verification). The pool's only levers are *spawn a worker* and, at orchestrator shutdown, *terminate its own children*. Everything between — which task a worker takes, when an idle worker exits — belongs to the store and the worker themselves. Hand-started workers remain fully supported; the pool treats them as capacity, not as foreign objects.

## 1. Configuration

**[Implemented — v0.3]** The project config owns the limits (`packages/core/src/config.ts:MaopConfigSchema`, field `pool`; the sub-object defaults to `{}` so `config.pool` is always present after parse):

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Pool off by default: without it, workers are started by hand exactly as before. |
| `maxWorkers` | `2` (min 1) | Upper bound on *pool-managed* workers running at once. |
| `runner` | `'claude'` | Runner passed to spawned workers (`mock` \| `claude` \| `herder`). |
| `roles` | `'all'` | Roles spawned workers may load: `'all'` expands to every catalog role at spawn time. |
| `idleStopMs` | `120000` (min 1000) | Passed to spawned workers as `--idle-exit`: a worker exits after this long with no successful claim. |
| `pollMs` | `1000` (min 100) | Claim-poll interval passed to spawned workers as `--poll`. |

**[Implemented — v0.3]** When `config.pool.enabled`, `Orchestrator.start` constructs a `WorkerPool` and drives `pool.tick()` on its own `setInterval(config.pollMs)` (the top-level poll interval, not `pool.pollMs`), exception-wrapped so a failing spawn pass never kills the orchestrator loop (`packages/orchestrator/src/orchestrator.ts`). `tick()` is also directly callable, which is how tests and the demo drive the policy deterministically.

## 2. The demand signal

**[Implemented — v0.3]** `Store.demandSummary(project?)` (`packages/core/src/store.ts:demandSummary`, shape `packages/core/src/types.ts:DemandSummary`) is a read-only snapshot of the claims `claimNext` could hand out right now:

- **`executeClaimable`** — tasks in `planning` or `ready` whose `run_after` has passed, with no active `execute` claim, and (for `ready` only) all deps satisfied. Deps gate real execution only; planning is exempt, mirroring `claimNext`. A `ready` task with no role is skipped (it matches no worker's role list in `claimNext`); a `planning` task counts under the planner role.
- **`verifyClaimable`** — tasks in `delivered` whose `run_after` has passed, with no active `verify` claim.
- **`rolesNeeded`** — the distinct roles those claims would run as: `planner` for planning, `task.verifyRole` for verify, else `task.role`.
- **`verifyDeliverers`** — each verify-claimable task id mapped to its latest delivery's `createdBy` (`''` when none), so the pool can tell whether an *independent* verifier exists.
- **`busyAgents`** — the distinct agents holding an active claim, across all projects. A claimed task has already left the two claimable counts, so its holder MUST NOT also count as capacity for them.
- **`items`** — every claim counted above as a `ClaimCandidate` (`packages/core/src/eligibility.ts`): task id, project, step, the role the claim runs as, the latest deliverer for verify claims, and the role's pinned version. This is what the pool judges each worker against.

**What the counts deliberately do not consider.** The two counts are an upper bound on dispatchable claims: they ignore role pins, project membership and the self-verification guard. The pool does not decide from the counts. It decides from `items`, applying those guards per worker (section 3), so **`claimNext` remains the single authority on assignment**: both use the same `claimEligibility` function, and `claimNext` re-checks everything at claim time. Consumers MUST NOT treat `demandSummary` as an assignment decision.

## 3. Spawn policy

**[Implemented — v0.3]** The per-tick decision is the pure function `decidePoolAction(view, blocked, probeDue)` (`packages/orchestrator/src/pool.ts:decidePoolAction`, exported so the policy is testable without processes). `view` holds the claimable `items`, the online workers as `Claimant`s (roles, the role versions they registered as `meta.roleVersions`, the projects they serve), `busyAgents`, `managedAlive`, `maxWorkers`, and the **spawn profile**: the worker a spawn would start, meaning `pool.roles` (or every catalog role) narrowed to roles the catalog has, at the catalog's current versions, serving this project, with a fresh id. It returns `{ action, unservable }`:

1. **Eligibility.** A worker can take a job only if `claimEligibility(job, worker)` passes: the same role, pin, project and no-self-verification rules `Store.claimNext` applies (authority.md §3.3, §4.3; task-records.md §5.2).
2. **Matching.** Idle workers (online and not busy) are matched to jobs one-to-one by maximum bipartite matching. Jobs the spawn profile could *not* take are matched first, so a worker that is the only fit for a job is kept for it.
3. **Spawn.** The unmatched jobs the spawn profile can take each need one more worker. Pending children (alive, not yet online or claiming) cover them first. If more are needed and `managedAlive < maxWorkers`, the action is `spawn`, otherwise `wait`. The cap counts managed children only; hand-started workers never consume the pool's budget.
4. **Unservable.** Unmatched jobs the spawn profile cannot take, and that no online worker (idle or busy) could ever take, are returned in `unservable` with the failed rule. Spawning would not help them, so the pool does not, and surfaces them instead (section 9).
5. **Blocked.** With a non-null `blocked` reason the action is `blocked-<reason>`, or `probe` when a crash block's cooldown has elapsed and an unblocked pool would spawn (section 5).

Verify independence needs no special case: a verify job is ineligible for its own deliverer, so when every idle worker delivered it, it stays unmatched and the pool starts a new worker. A pending child has delivered nothing, so it counts as the independent verifier already on its way.
**[Implemented — v0.3]** **One spawn per tick.** `WorkerPool.tick()` spawns at most one worker per pass (`packages/orchestrator/src/pool.ts:WorkerPool.tick` — a single `spawnWorker()` after a single decision). Demand for three workers brings them up over three ticks. This is deliberate: each spawn changes the capacity the next decision reads, and ramping one-at-a-time lets a newly online worker absorb demand before the pool commits another process.

**[Implemented — v0.3]** The spawned command is the bundled harness entry, run from the MAOP repo root with the project root as working directory (`WorkerPool.spawnWorker`):

```
<repoRoot>/node_modules/.bin/tsx <repoRoot>/packages/harness/src/main.ts \
  --id pool-<n>-<xxxx> --roles <pool.roles, or every catalog role when 'all'> \
  --projects @active --runner <pool.runner> --poll <pool.pollMs> --idle-exit <pool.idleStopMs>
```

The worker id is `pool-<n>-<xxxx>`: `<n>` a per-process counter, `<xxxx>` four lowercase hex characters from `node:crypto` `randomBytes`, making the id unique per spawn — across orchestrator restarts and instances. This matters because an orphaned worker of a SIGKILLed orchestrator keeps running until idle-exit: a reused id would merge two live processes into one `workers` row via `upsertWorker`, the orphan's exit would mark the live worker offline, and the self-verify guard compares agent ids, so identity reuse would corrupt independence attribution. Everything that recognizes managed workers does so by the `agent:pool-` prefix, which the suffix preserves.

`cwd` is `config.root` (where `maop.config.json` lives), so the worker loads the same config, database, and catalog the orchestrator serves. `--projects @active` is passed explicitly (projects.md §4; **[Implemented — v0.4]**, replacing v0.3's single `--project <config.project>`): the worker MUST re-read the active registered projects on every poll and re-register `workers.meta.projects` when the set changes (marking its row `meta.followsActiveProjects`), so a project created or unarchived while workers run is served by them without a respawn, and an archived one is dropped at the next poll; the pool judges such a worker's capacity against the current active set. A follow-mode worker with no active project claims nothing. Stdio is piped and each line is prefixed `[pool-<n>-<xxxx>] ` onto the orchestrator's own stdout/stderr (`writePrefixed`), so one terminal shows the whole system. The worker registers as `agent:pool-<n>-<xxxx>` and is subject to every guard any hand-started worker is — the pool grants no authority (section 7).

## 4. Capacity accounting

**[Implemented — v0.3]** A worker is capacity only for the jobs it can take (section 3). `idle` is the `workers`-table rows with `status = 'online'` (read in `WorkerPool.tick` via `Store.listWorkers`) whose id is not in `busyAgents`. Pending children are `max(0, managedAlive − registered)`, where `registered` is the distinct `agent:pool-` ids that are online or in `busyAgents`. Consequences that are normative:

- **Busy workers do not count.** With one busy worker, one independent ready job and room under `maxWorkers`, the pool MUST spawn. A claim marks a worker busy even if its row currently reads offline, so it is never mistaken for a pending child.
- **Ineligible workers do not count.** An idle worker that runs other roles, an unapproved version of a pinned role, or serves another project is not capacity for that job. When the spawn profile can take it and there is room, the pool MUST spawn.
- **Hand-started workers count.** Any idle online worker is capacity for the jobs it can take, however it was started. A human who runs `maop-worker` beside an enabled pool reduces what the pool spawns; the pool MUST NOT discount foreign workers.
- **Children count before their first heartbeat.** A just-spawned child is alive but has no `workers` row until it registers. Counting it as capacity anyway is the no-double-spawn guard: otherwise every tick between spawn and first heartbeat would re-read the same demand and spawn again. The same pending child suppresses the verify-independence clause, which ignores capacity and would otherwise re-spawn every tick for the same reason.

Online status itself is heartbeat-driven: the orchestrator's sweep marks workers with a stale heartbeat offline (`packages/orchestrator/src/orchestrator.ts`, `WORKER_OFFLINE_MS` = 30 s), so a dead worker stops counting as capacity within one sweep. A busy worker refreshes its row every 10 s (`worker.ts`, `WORKER_HEARTBEAT_MS`), independently of the claim lease, so a long run does not read as dead.

A worker registered without `meta.roleVersions` (an older harness) reports no version, which is what `claimNext` sees: it is not capacity for a pinned role, so the pool starts a replacement that reports the version when there is room. The dashboard says the old worker needs a restart or upgrade (role-catalog.md §5).

- **An alive orphan counts as capacity.** A pool worker orphaned by a SIGKILLed orchestrator keeps polling and heartbeating until its own `--idle-exit`, so a new orchestrator's pool sees it online under the `agent:pool-` prefix and counts it. That is correct: the orphan really claims work from the same shared record, and discounting it would double-spawn against demand it is already serving. Spawn-unique ids (section 3) keep the orphan's row separate from any new worker's.

**[Defined — target v0.4]** Db-level pool lease: at most one pool instance per shared record. A `pool_lease` row (holder id + heartbeat, renewed on each pool tick) MUST be acquired before the first spawn; a second orchestrator starting against the same record finds a fresh lease and MUST run with its pool inert (recording why, once), taking over only when the lease goes stale. Enforcement point: `WorkerPool.tick` guarded by a `Store` lease acquire/renew, so orphan handling stops relying on id uniqueness alone.

## 5. Worker lifecycle

**[Implemented — v0.3]** **Idle stop is the worker's own act.** The pool never sends a signal to a possibly-busy worker — it has no way to know a worker is idle rather than mid-attempt, and killing a mid-attempt worker would burn lease time for nothing. Instead the spawn command passes `--idle-exit <pool.idleStopMs>` (`packages/harness/src/main.ts`, flag `idle-exit`, validated by `parsePositiveIntFlag`) and the worker's own loop exits: `Worker.run` (`packages/harness/src/worker.ts`) tracks `lastClaimAt`, resets it on every successful claim, and when `idleExitMs` is set and exceeded with no run in flight, logs one line, breaks the loop, marks itself offline in the `finally` (`Store.markWorkerOffline`), and exits 0. A worker started without the flag polls until `stop()` — hand-started workers keep their old behavior.

**[Implemented — v0.3]** **Graceful shutdown.** The first `SIGTERM` or `SIGINT` sets the worker's stopping flag only (`Worker.run`'s `onSignal`): no new claims, the in-flight attempt finishes and completes its fenced `completeStep` write, then the process exits 0. A second signal force-exits 130, and the lease reaper requeues the in-flight work from its checkpoint (execution.md §1.3). Aborting the first time would discard real work the lease still fences.

**[Implemented — v0.3]** **Exit handling** (`WorkerPool.onChildClose`). Cleanup is attached to the child's `'close'` event, not `'exit'`: a failed spawn (ENOENT/EACCES/EMFILE) emits `'error'` + `'close'` but never `'exit'`, and `'close'` fires exactly once in both the success and the spawn-failure case, after stdio drains. Every close removes the child from the managed set — so a failed spawn can never linger as phantom capacity — and appends `pool.worker.stopped`. A spawn failure (the child never got a pid) is recorded with `pid` and `code` null plus the error message, counts toward the crash breaker exactly like a crash, and never arms the survive timer (a leaked timer would later reset the breaker for a worker that never ran).

**[Implemented — v0.3]** **Crash backoff and probe recovery** (`CrashBreaker` in `pool.ts`, a clock-injected state machine separate from the process plumbing). A nonzero exit — or a spawn failure — within 10 s of spawn (`CRASH_WINDOW_MS`) counts as a crash; at 3 consecutive (`CRASH_LIMIT`) the pool records `pool.blocked` carrying the reason plus the last 500 characters of the child's stderr (`STDERR_TAIL_CHARS`) and pauses spawning. Recovery is real, not aspirational: while crash-blocked, once 60 s (`PROBE_COOLDOWN_MS`) have elapsed since the block was (re)armed and demand still exists, `tick()` spawns ONE **probe** worker (`decidePoolAction` returns `'probe'`). A probe — or any child — surviving past the 10 s window clears the block and fully resets the breaker (the `surviveTimer` in `spawnWorker`, mirrored by the survived branch of `onChildClose`); a probe crashing re-arms the block with the cooldown doubled, capped at 15 min (`PROBE_COOLDOWN_MAX_MS`); a probe exiting 0 inside the window restarts the cooldown without doubling. Static blocks (section 6) never probe and last until restart. Exits *after* the window — idle exits, graceful stops, even late crashes — reset the counter and never trip the backoff: the lease reaper, not the pool, owns recovering whatever a dead worker left claimed (execution.md §1.3); the pool's next tick simply sees the demand again and may spawn a replacement.

**[Implemented — v0.3]** **Orchestrator shutdown.** Spawned children do not die with their parent, so both orchestrator stop paths (the returned async `stop()` and the `EADDRINUSE` error path) clear the pool timer and call `pool.stop()` (`packages/orchestrator/src/orchestrator.ts`). `stop(opts?: { graceMs?: number })` is async: it SIGTERMs every managed child (the graceful path above — each finishes its current attempt and exits 0), waits up to `graceMs` (default 10 000 ms) for the managed set to drain, SIGKILLs stragglers — safe, because the lease reaper requeues whatever a killed worker left claimed — and resolves once the set is empty. Callers (`main.ts`, the CLI's `orchestrator` and `demo --pool` commands) await it *before* closing the store; audit writes from child-lifecycle callbacks are additionally wrapped so a close landing after `store.close()` can never throw into the event loop. This is the *only* circumstance in which the pool signals a worker.

## 6. Preflight and blocking

**[Implemented — v0.3]** Two static checks block spawning before a single process starts, each recording `pool.blocked` exactly once:

- **tsx missing.** The `WorkerPool` constructor verifies `<repoRoot>/node_modules/.bin/tsx` exists (`WorkerPool` constructor → `tsxBin`); absent, the pool is statically blocked with a "run npm install" hint.
- **Runner unavailable.** Before the first spawn, `runnerPreflight` replicates the harness's availability checks minimally: `claude` needs `ANTHROPIC_API_KEY` or a `claude` binary on PATH; `herder` needs `herder` on PATH (`hasOnPath`, mirroring `packages/harness/src/runners/util.ts`); `mock` is always available. Unavailable → one `pool.blocked` with the reason and hint, no spawn. The spawned worker still runs its own, fuller startup validation (`createRunner(kind).available()` in `packages/harness/src/main.ts` — SDK importability, `herder doctor`), which the pool does not duplicate.

Static blocks persist until orchestrator restart and never probe; crash blocks recover via the probe cycle of section 5 (`WorkerPool.block`, `blockedKind`). While blocked, `decidePoolAction` returns `blocked-<reason>` and `tick()` spawns nothing — except the single probe a due crash block allows.

## 7. Limits and the trusted boundary

**[Implemented — v0.3]** The pool spawns exactly one program: the bundled harness entry `packages/harness/src/main.ts`, via the repo's own `tsx` binary (`WorkerPool.spawnWorker` — command and argv are built from config and catalog, never from task content). Nothing on the shared record — no task, no delivery, no event — can alter what the pool executes. A spawned worker holds no authority a hand-started one lacks: it obtains work only through `claimNext` with all claim-time guards, and its registration binds it to the project whose root it was spawned in (authority.md §3.3).

**[Implemented — v0.3]** POSIX only for v0.3: the spawn uses the `node_modules/.bin/tsx` symlink directly, which on Windows would need the `.cmd` shim and `shell: true` semantics (noted in the `pool.ts` header).

**[Defined — target v0.4]** Windows spawn support: `spawnWorker` MUST resolve the platform-correct tsx launcher (`.cmd` shim on win32) instead of assuming the POSIX symlink. Enforcement point: `WorkerPool.spawnWorker` / `tsxBin`, with the constructor preflight checking the resolved path.

**[Implemented — v0.3]** Role-aware demand: work no worker configuration can take is not spawned for. It is listed in `PoolStatus.unservable` and noted once on the task (section 9).

**[Defined — target v0.4]** Operator unblock: a static `pool.blocked` (runner unavailable, tsx missing) currently requires an orchestrator restart after the fix. An explicit reset — `POST /api/pool/unblock` re-running the preflight — MUST clear it without a restart, and MUST append a matching audit event. Enforcement point: `packages/orchestrator/src/api.ts` calling a new `WorkerPool.unblock()`.

## 8. Audit events

**[Implemented — v0.3]** Every lifecycle step appends to the `events` table as a *global* audit row — `task_id` null, actor `pool` — because pool activity belongs to the system, not to any one task (`WorkerPool.event`; constants in `packages/core/src/types.ts:EVENT`):

| Event | When | Data |
|---|---|---|
| `pool.worker.started` | On spawn | `{ workerId, pid, roles, runner }`, plus `probe: true` for a crash-block probe |
| `pool.worker.stopped` | On child close (any cause) | `{ workerId, pid, code, signal }`; a failed spawn records `pid` and `code` null plus `error` |
| `pool.blocked` | Once per block or probe re-arm (static or crash) | `{ reason }` (crash blocks embed the stderr tail and the probe timing) |

The spawned worker's own `worker.online` / `worker.offline` rows and all of its claim/delivery events appear exactly as a hand-started worker's would — the pool adds provenance for the *process*, the worker provides it for the *work*.

## 9. Failure surfacing

**[Implemented — v0.3]** Every way the pool can fail to serve demand is visible without reading logs:

- `GET /api/pool` returns `PoolStatus` — `{ enabled, maxWorkers, runner, managed: [{workerId, pid, startedAt}], blocked, blockedKind, nextProbeAt, unservable: [{taskId, title, step, role, missing}] }` (`WorkerPool.status`, route in `packages/orchestrator/src/api.ts`). `blockedKind` is `'static' | 'crash' | null`; `nextProbeAt` is the ISO time the next probe worker may spawn, non-null only while crash-blocked — so a dashboard can say honestly whether a block will retry itself and when. When no pool exists (disabled, or an app built without one) the route returns the *same shape* with inert values `{ enabled: false, maxWorkers: 0, runner: null, managed: [], blocked: null, blockedKind: null, nextProbeAt: null, unservable: [] }`, so clients never need a second schema for "pool off".
- The dashboard Workers view renders the pool panel — managed count over `maxWorkers`, runner, and the `blocked` reason in the attention style when set — and tags pool-managed workers (id prefix `agent:pool-`) with a `pool` pill (`packages/dashboard/public/app.js:poolPanel`). With the pool enabled and no workers yet, the empty state says the pool starts them as work becomes claimable, so "zero workers" reads as the design, not a fault.
- `pool.blocked` names what will clear the block in its reason text: the missing binary or env var for static blocks; for crash blocks, when the next probe worker retries and that any worker surviving the 10 s window clears the block (sections 5–6).
- Work no worker configuration can take is listed in the pool panel under "Waiting work no worker can take", each entry naming what is missing: a role absent from the catalog, a role `pool.roles` leaves out, or a pin the catalog's version does not match, with the change that fixes it. The same text is appended once per task as a `note` by actor `pool` (`WorkerPool.noteUnservable`), so it also shows in the task's timeline.

A delivered task whose only idle workers are its own deliverer is *not* a pool failure — the verify-independence clause spawns through it when capacity allows (section 3), and when the cap forbids that, the orchestrator's existing stalled-verification surfacing applies.
