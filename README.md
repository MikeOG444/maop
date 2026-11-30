# MAOP — Multi-Agent Orchestration Platform

[![ci](https://github.com/MikeOG444/maop/actions/workflows/ci.yml/badge.svg)](https://github.com/MikeOG444/maop/actions/workflows/ci.yml)

An open-source platform for **asynchronous agent work**: an orchestrator, pull-based worker harnesses, a versioned role catalog, and durable shared task records — with a functional control dashboard where humans observe passively and act only when a decision is genuinely theirs.

MAOP is a reference implementation of the [Guiding Principles for Asynchronous Agent Work](docs/guiding-principles.md):

- **The handoff is the unit of collaboration.** Every task is a written spec (outcome, owner, scope, acceptance criteria); every result is a recorded delivery with checks and evidence.
- **Work is asynchronous by default.** Workers pull eligible steps from the shared record; nothing talks point-to-point.
- **Delivery, verification, and presentation are separate events**, performed by different roles.
- **Retries preserve progress and avoid duplicate effects**: lease-based claims with fencing tokens, checkpoints, idempotent outbox for external actions.
- **Humans approve consequential actions reserved for them** — and nothing else. The dashboard's decision inbox is the single required human touchpoint.
- **Every task has a way to stop**: bounded attempts, cancellation, supersession.

## Quick start

```bash
npm install
```

```bash
npm run maop init
```

`init` writes a config with the **worker pool enabled**: the project defines the roles, skills, and operating limits (`maop.config.json` + the role catalog), and MAOP manages the workers within them. You never run a worker command.

Start the orchestrator:

```bash
npm run maop orchestrator
```

**Then release a PRD — that's the whole job.** In MAOP's vocabulary, *releasing* a PRD is `intake --dispatch`; *saving a draft* is `intake` without it. Point intake at any document, ready or not:

```bash
npm run maop -- intake my-prd.md --outcome "What done means" --owner human:you --dispatch
```

The document is copied into the durable record and a role-less task is created. With zero workers running, the pool starts one and hands it the planner role; the plan fans out into child tasks; the pool reuses idle workers or starts more (up to `pool.maxWorkers`) as jobs become ready; each delivery is verified by a *different* worker than the one that made it (`claimNext` refuses self-verification); idle workers stop themselves. The dashboard at `http://127.0.0.1:4100` shows the result, a specific blocker (an unavailable runner, a missing `tsx` binary, or crash backoff — surfaced as `pool.blocked` on the record and in the Workers view; a pool that is simply at capacity is not blocked, it just shows managed workers at `maxWorkers` in the pool panel and `GET /api/pool`), or a decision that needs you in the inbox.

Not ready to commit? Save a draft instead:

```bash
npm run maop -- intake my-prd.md
```

Without `--dispatch` the task always parks in `intake` — a durable state that is never dispatched and never starts a worker, even when the spec is complete — with any gaps recorded. Release it later in chat (the `maop-intake` Claude Code skill interviews you and dispatches), with `maop task release <id>` or Release in the dashboard (both show the target and pin the base at that moment), or with `maop task revise` (a revision that leaves the spec complete moves it out of `intake`). See [docs/intake.md](docs/intake.md) for both paths.

### Projects

A project is a Git repository MAOP works in. Released work branches from the project's committed HEAD (uncommitted changes are never visible to agents), and the base is pinned on the PRD when you release it. Set a Projects folder once, then open, clone, or create projects — every change is previewed first and nothing is ever overwritten:

```bash
npm run maop -- projects folder ~/Projects
npm run maop -- projects open ~/code/my-repo          # in place: never moved or copied
npm run maop -- projects clone https://github.com/acme/widget.git
npm run maop -- projects new my-idea                   # git init + an initial commit
npm run maop -- intake my-prd.md --project my-repo --outcome "…" --owner human:you --dispatch
```

The dashboard's **Projects** tab does the same, and **PRDs → New PRD** pastes a PRD, shows where it will land (project, repository, base branch, base commit) and saves a draft or releases it. The pool serves every active project; archive a finished one to stop serving it (history stays). See [docs/spec/projects.md](docs/spec/projects.md).

The pool's limits live in the project config:

```jsonc
"pool": {
  "enabled": true,      // false: run workers by hand (below)
  "maxWorkers": 2,      // upper bound on pool-managed workers
  "runner": "claude",   // or "mock" (offline) / "herder"
  "roles": "all",       // or a list restricting what spawned workers may load
  "idleStopMs": 120000, // a worker exits itself after this long with no claim
  "pollMs": 1000        // claim-poll interval passed to spawned workers
}
```

Prefer to manage workers yourself? Set `pool.enabled` to `false` and start them by hand — a worker only claims tasks whose role is in its `--roles` list, so cover every role your tasks use, including `planner`:

```bash
npm run maop -- worker --roles planner,implementer,verifier,tech-writer --runner claude
```

You can also create fully-specified tasks directly:

```bash
npm run maop -- task create --title "Write release notes" --outcome "Release notes for v0.1 in docs/release-notes.md" --owner human:you --role tech-writer --criterion "Covers all merged changes" --criterion "Under 300 words"
```

Or watch a full lifecycle first, with no setup:

```bash
npm run maop demo             # in-process: three tasks through the lifecycle
npm run maop -- demo --pool   # zero workers: one released PRD; the pool starts, reuses and stops real workers
npm run maop -- demo --tree   # oversized PRD: a brief planned at a second level, parallel work, a dependency wait
```
To watch the same flow with real agents (makes model calls, takes several minutes, needs the `claude` runner), run the live demo from an empty directory outside this checkout:

```bash
MAOP=/path/to/maop
mkdir -p /tmp/maop-live && cd /tmp/maop-live
"$MAOP/node_modules/.bin/tsx" "$MAOP/packages/cli/src/main.ts" demo --live
```

It releases `examples/live-demo-prd.md` through `maop intake --dispatch`. It runs in a named project (`tidy-docs`). It passes only if every planned job stays in that project, the planner's own plan carries the dependencies, two jobs execute in parallel on different workers, every delivery is independently verified, the PRD task's delivery links the verified quickstart, command reference and FAQ and each link resolves to that version through the API, and every worker exits by itself.

Oversized PRDs are planned as deeply as they need (docs/prd/oversized-prd-planning.md). The planner sizes each PRD and brief from the work, not its length: a single task, a flat plan, or an oversized plan whose child briefs get their own planning passes. Limits are configured in `maop.config.json` under `planning`: 3 levels, 40 generated briefs and tasks per intake, and 3 distinct rounds per task revision. Two more live runs use the same empty-directory setup:

```bash
"$MAOP/node_modules/.bin/tsx" "$MAOP/packages/cli/src/main.ts" demo --live --sizing   # three fixtures: single, flat, oversized
"$MAOP/node_modules/.bin/tsx" "$MAOP/packages/cli/src/main.ts" demo --live --tree     # examples/oversized-prd.md, named project, zero workers
```

The dashboard's **Map** tab shows each released PRD's work tree: briefs and tasks, their states, what each waits for, blockers, pending decisions and verified results. `maop task replan <id>` sends a planned task back to planning with its tree intact, after a planning stop or to add missing work.


Keep the record useful over time:

```bash
npm run maop report                 # telemetry: totals, per-role stats, top costs, improvement signals
npm run maop metrics -- --project p  # totals + breakdown: All projects → Project → PRD, one time range
npm run maop purge                  # dry run: what old terminal tasks would be deleted
npm run maop -- purge --yes --workspaces --vacuum   # actually delete, with workspaces + VACUUM
```

## Components

| Package | What it is |
| --- | --- |
| `@maop/core` | The shared task record: SQLite store, task lifecycle, atomic lease claims with fencing, append-only events, checkpoints, decisions, transactional outbox |
| `@maop/catalog` | Role catalog: roles as `role.yaml` + `instructions.md` with content-hash versions; pinned, trust-tiered skill registry seeded from curated catalogs |
| `@maop/orchestrator` | Watcher loops (routing, lease reaper, lifecycle advancement), the worker pool (starts/reuses/replaces workers within project limits), HTTP API + SSE, serves the dashboard |
| `@maop/harness` | Worker harness: claim → load role → run → report structured outcome. Runners: `mock`, `claude` (Claude Agent SDK), `herder` ([herder.sh](https://herder.sh), optional) |
| `@maop/dashboard` | Control dashboard: board with a *Needs you* area, per-PRD progress view (results, live workflow map, task list, named waiting reasons), task detail with full audit timeline, decision inbox, workers, roles |
| `@maop/cli` | `maop` — init, intake, tasks, decisions, workers, roles, catalog, orchestrator, worker, report, purge, demo |

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design, [docs/spec/](docs/spec/README.md) for the normative specification (records, state machine, roles, authority, harness contract, execution), [docs/catalog.md](docs/catalog.md) for roles and skills, and [docs/herder.md](docs/herder.md) for running workers under herder.

## Runners

- **mock** — deterministic, for tests and the demo.
- **claude** — runs Claude Code headless per task via the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), in an isolated workspace, with the role's instructions, tool allowlist, model, turn/budget limits. Requires `ANTHROPIC_API_KEY` or a logged-in `claude` CLI.
- **herder** — delegates execution to a [herder](https://herder.sh) daemon: account failover on usage limits, durable session journals, remote approvals from herder's own apps. Optional; see [docs/herder.md](docs/herder.md).

## Development

```bash
npm run typecheck
```

```bash
npm test
```

## Status

v0.3 — single-machine, single SQLite file, API bound to localhost; the orchestrator now manages its own worker pool (POSIX only). The contracts (claims, fencing, outbox, role pinning) are the stable part; the store can grow into Postgres without changing them. The full normative spec lives in [docs/spec/](docs/spec/README.md); the blocks marked **[Defined]** there are the roadmap.

## License

MIT
