# Intake — bringing work into MAOP

Intake is MAOP's front door, and it is built on one assumption: **what arrives
is usually not ready**. A PRD with no owner, a half-written spec, a pasted
Slack thread, a one-line idea — all of these are legitimate inputs. Intake
never demands that a document be finished before it can enter the system; it
demands only that nothing underspecified ever reaches the planner.

Intake records the full handoff (see task-records.md §2). Acceptance criteria come from the document's own "Acceptance criteria" or "Acceptance checks" section (recorded as `PRD-1`, `PRD-2`… with their source lines) plus any `--criterion` flags. Scope comes from its "Scope" section or `--scope`, and the deliverable from its "Deliverables" or "What to produce" section or `--deliverable`. The verifier checks exactly these criteria and never derives its own. `--dispatch` refuses a handoff with gaps and names each one. `--project` names a registered project (unknown ids are refused, listing the known ones; default: the default project setting, else `config.project`). Every intake prints the release target — project, repository, base branch, base commit — and a release pins that base on the task (`scope.baseBranch`, `scope.baseCommit`); a draft pins nothing until it is released with `maop task release <id>` or Release in the dashboard. See [spec/projects.md](spec/projects.md) §3.

Two things are always true after `maop intake <file>`:

- The document is copied into the state directory (`.maop/docs/` by default)
  under a timestamped name, and that copy's **absolute path** is referenced in
  the task's `context` (prefixed `doc:`). Workers run in their own workspace
  directories, and v0.2 is single-machine, so an absolute path is readable by
  every local worker. The copy is the durable record; your original is
  untouched.
- Where the task lands follows one rule: **without `--dispatch` it always
  parks in `intake`**, even when the spec is complete; with `--dispatch` (which
  refuses an incomplete spec) it is created normally and lands `tasked`.

In the words of the PRDs this feature came from: **releasing** a PRD is
`maop intake <file> --dispatch`; **saving a draft** is `maop intake <file>`
without it. A released PRD is picked up by the fleet — and when the worker
pool is enabled (`pool.enabled` in `maop.config.json`, the default for new
`maop init` projects), MAOP starts the workers itself: nobody runs a worker
command. A draft parks and starts nothing.

`intake` is a durable parking state. The orchestrator never dispatches from it,
so a task can sit there for a day or a month with its gaps recorded, waiting
for someone to finish the thinking. Nothing rots silently — `maop task list
--state intake` shows exactly what is parked. If a parked task turned out to be
noise, cancel it (`maop task cancel <id>`); `maop purge` removes it once it is
canceled, since purge only takes terminal states.

## Path A — chat-first (preferred for raw documents)

Most documents need a short conversation, not a form. Open this repository in a
Claude Code session and ask it to feed your document into MAOP (or just mention
the file and MAOP together). The `maop-intake` skill guides a brief interview:

- **Outcome** — what does done mean, in prose a stranger could act on?
- **Owner** — which human is accountable for accepting the result?
- **Acceptance criteria** — checks a verifier can actually evaluate, not vibes.
- **Scope and priority** — what is out of bounds; how urgent is this?

The skill surfaces what the document already answers rather than re-asking it,
then runs `maop intake` with `--dispatch` and the distilled fields. The
original document rides along as context, so the planner reads your full PRD,
not just the distilled summary. If you are not ready to commit, the skill runs
without `--dispatch` and the task parks in `intake` instead — always, even
when every field is already filled in.

## Path B — direct

```bash
npm run maop -- intake notes/payments-prd.md
```

Without `--dispatch` this always parks the task in `intake` — durable, never
dispatched, even when the spec is complete — and prints any missing fields plus
both refinement paths. Revise whenever ready:

```bash
echo '{"outcome": "Refunds self-serve within 90 days", "owner": "human:mike"}' > patch.json
npm run maop -- task revise t_abc123 --file patch.json --reason "completed spec"
```

A revision that leaves the spec complete moves the task out of `intake`
automatically. If you already know the fields and want it planned now, skip
the parking entirely:

```bash
npm run maop -- intake notes/payments-prd.md \
  --outcome "Refunds self-serve within 90 days" --owner mike --dispatch
```

`--dispatch` refuses (exit 1, gaps listed) unless title, outcome, and owner are
all present. That refusal is the design center: chat or revision can take as
many rounds as the document needs, but the planner only ever sees finished
specs.

## What happens downstream

An intake task is created **without a role** on purpose — decomposition is the
planner's job. Once the task is complete and dispatched:

1. **Planning** — with the pool enabled, MAOP starts (or reuses) a worker and
   hands it the planner role; the planner reads the attached document and
   returns `plan.children`; the store creates the child tasks and makes the
   parent depend on them. Children order themselves with plan-local names
   (`key` upstream, `dependsOn` downstream), so each child is created with its
   dependencies already in place.
2. **Parallel execution** — workers pull eligible children by role, each under
   a lease-based claim with fencing tokens. The pool adds workers as jobs
   become ready, up to `pool.maxWorkers`; jobs whose dependencies are not yet
   met wait, visibly, in the record.
3. **Verify** — a separate role checks each delivery against the acceptance
   criteria and records evidence. `claimNext` refuses self-verification, and
   the pool starts another worker if everyone online delivered the work
   themselves — so the checker is always a different worker.
4. **Present** — verified work is presented to the owner (and waits for an ack
   when the task requires one), then closes. The PRD task's own delivery links
   the exact verified version of every planned job, so opening the PRD shows
   the finished work.

Watch any of it with `maop task show <id>`, the events log, or the dashboard —
which shows the result, a named blocker (a `pool.blocked` row says what will
clear it), or a decision waiting in the inbox. Run `maop demo --pool` to watch
the whole flow against an empty pool with the mock runner.

## Oversized PRDs

A PRD whose outcomes need their own planning is planned in levels. The planner records its size decision and rationale on every plan:
- **single:** one role delivers it; routed straight to that role.
- **flat:** every task can be specified now.
- **oversized:** at least one outcome needs its own planning pass first, so it becomes a child brief, planned in turn.

Every brief and task inherits the project and the pinned source PRD, carries a complete handoff, and links to its parent. A parent closes once its children are verified. MAOP either assembles the verified outputs itself, or the owning role combines them. Either way an independent verifier checks the result against the parent's own criteria, and a failed criterion keeps it open until the missing work is added with `maop task replan`.

Branches stop locally:
- **Limits:** depth, total work, or planning rounds.
- **No progress:** a replan that adds nothing.
- **Owner decisions:** routed to the inbox.
- **Missing source material:** a blocker on the affected branch.

In every case independent work keeps moving. Each stop names what remains unresolved and what unblocks it. The dashboard's Map tab shows the tree.

## Worked examples

**Path A.** You drop `payments-prd.md` (a real but ownerless PRD) into the repo
and tell Claude Code "get this into maop". The skill reads it, notes the PRD
already states the outcome and three testable criteria, asks only "who owns
acceptance, and is anything out of scope?", then runs intake with `--dispatch`.
You get a task id and a dashboard link; the planner fans it out while you do
something else.

**Path B.** You have ten minutes and a half-formed idea in `idea.md`. You run
`npm run maop -- intake idea.md`, it parks in `intake` with `missing: outcome,
owner` recorded, and you close the laptop. Next week you revise it with the two
missing fields and it routes to planning. Nothing was lost, and nothing was
dispatched before it was ready.
