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

**Bring a PRD — that's the front door.** Point intake at any document, ready or not:

```bash
npm run maop -- intake my-prd.md --outcome "What done means" --owner human:you --dispatch
```

The document is copied into the durable record, a role-less task is created, and the planner decomposes it into child tasks. Not ready to commit? Drop the flags:

```bash
npm run maop -- intake my-prd.md
```

Without `--dispatch` the task always parks in `intake` — a durable state that is never dispatched, even when the spec is complete — with any gaps recorded. Release it later in chat (the `maop-intake` Claude Code skill interviews you and dispatches) or with `maop task revise` (a revision that leaves the spec complete moves it out of `intake`). See [docs/intake.md](docs/intake.md) for both paths.

Then run the fleet:

```bash
npm run maop orchestrator
```

```bash
npm run maop -- worker --roles planner,implementer,verifier,tech-writer --runner claude
```

A worker only claims tasks whose role is in its `--roles` list, so the list must cover every role your tasks use — including `planner`, which handles intake-dispatched and other role-less tasks. Open the dashboard at `http://127.0.0.1:4100`.

You can also create fully-specified tasks directly:

```bash
npm run maop -- task create --title "Write release notes" --outcome "Release notes for v0.1 in docs/release-notes.md" --owner human:you --role tech-writer --criterion "Covers all merged changes" --criterion "Under 300 words"
```

Or watch a full lifecycle in-process first, with no setup:

```bash
npm run maop demo
```

Keep the record useful over time:

```bash
npm run maop report                 # telemetry: totals, per-role stats, top costs, improvement signals
npm run maop purge                  # dry run: what old terminal tasks would be deleted
npm run maop -- purge --yes --workspaces --vacuum   # actually delete, with workspaces + VACUUM
```

## Components

| Package | What it is |
| --- | --- |
| `@maop/core` | The shared task record: SQLite store, task lifecycle, atomic lease claims with fencing, append-only events, checkpoints, decisions, transactional outbox |
| `@maop/catalog` | Role catalog: roles as `role.yaml` + `instructions.md` with content-hash versions; pinned, trust-tiered skill registry seeded from curated catalogs |
| `@maop/orchestrator` | Watcher loops (routing, lease reaper, lifecycle advancement), HTTP API + SSE, serves the dashboard |
| `@maop/harness` | Worker harness: claim → load role → run → report structured outcome. Runners: `mock`, `claude` (Claude Agent SDK), `herder` ([herder.sh](https://herder.sh), optional) |
| `@maop/dashboard` | Control dashboard: board, task detail with full audit timeline, decision inbox, workers, roles |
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

v0.2 — single-machine, single SQLite file, API bound to localhost. The contracts (claims, fencing, outbox, role pinning) are the stable part; the store can grow into Postgres without changing them. The full normative spec lives in [docs/spec/](docs/spec/README.md); the blocks marked **[Defined]** there are the roadmap.

## License

MIT
