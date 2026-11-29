# Contributing to MAOP

Thanks for considering a contribution.

## Ground rules

- **The guiding principles are the spec.** [docs/guiding-principles.md](docs/guiding-principles.md) defines the semantics; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) maps them to code. A change that violates a principle (e.g. a step-finishing write that isn't fenced by a claim token) will be declined even if it works.
- **The shared record is the only coordination channel.** Orchestrator and workers must never grow a side channel.
- Keep dependencies minimal. New runtime deps need a reason in the PR description.

## Setup

```bash
npm install
```

```bash
npm run typecheck && npm test
```

```bash
npm run maop demo
```

All three must pass before and after your change. `maop demo` is the end-to-end gate: created → routed → executed → delivered → verified → presented → done, in-process, deterministic.

## Code conventions

- TypeScript strict ESM, run from source with tsx. Relative imports inside a package carry explicit `.ts` extensions; cross-package imports use `@maop/<name>`.
- State transitions live in `@maop/core` and are guarded (`WHERE state IN (...)`). Never `UPDATE tasks SET state` outside `packages/core/src/store.ts`.
- Every mutation appends an event. If you add a record type, add its event vocabulary to `EVENT` in `types.ts`.
- Tests: vitest, `Store(':memory:')`, no sleeps — manipulate `expires_at` / `run_after` through `store.db` when time matters.

## Adding a role

Create `catalog/roles/<name>/role.yaml` + `instructions.md` (see existing roles). Instructions must state what the role owns, what it hands off, the scope-mismatch rule, and the approval rule. Pin it with `maop roles pin <name>`.

## Adding a skill to the registry

Add an entry to `catalog/skills/registry.json` with the upstream repo (originals, not mirrors), then `maop catalog pin <name>` and `maop catalog vendor <name>`. Skills are curated, not audited — review the SKILL.md you vendor. See [docs/catalog.md](docs/catalog.md).

## Reporting security issues

See [SECURITY.md](SECURITY.md) — please don't open public issues for vulnerabilities.
