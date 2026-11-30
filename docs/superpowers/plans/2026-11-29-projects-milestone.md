# Milestone: real project work from one local orchestrator

Owner goal: open an existing repo or start a new project, release a PRD, and
come back to actual files and a verified Git result. The dashboard and CLI set
projects up through the same rules (one implementation in `@maop/core`).

## The owner's journey (what this milestone must make true)

1. **First run.** `maop projects` / the dashboard Projects view says what a
   project is and asks for a Projects folder once (suggesting `~/Projects`).
   The existing `default` project is already listed with its 36 tasks of
   history, marked "no repository — inline deliverables".
2. **Add a project** three ways, every one previewed before anything touches
   disk: *Open* a local path (in place, never copied), *Clone* a URL (into a
   destination or `<folder>/<repo-name>`), *New* (git init in a destination or
   `<folder>/<name>`, with an initial empty commit so branches have a base).
   The preview shows the resolved path, what will happen, and problems
   (collision → never overwrite, suggest a free name) and warnings (dirty tree,
   no commits, not a repo).
3. **Release a PRD into a project.** Before release the owner sees the target:
   project, repo path, base branch, base commit, and "uncommitted changes are
   not visible to agents". Release pins that base on the root task. Drafts stay
   drafts. Works from CLI (`maop intake --project`) and the dashboard (New PRD).
4. **Walk away.** The pool serves every active project. Each task works on its
   own branch in its own workspace; dependent tasks start from their verified
   prerequisites; a parent integrates its children on an integration branch;
   the integrated commit is verified independently.
5. **Come back.** The PRD page shows: result branch (also published as a local
   branch `maop/...` in the project repo; working tree and current branch never
   touched), commit, diff stat + diff, test evidence, workspace path, and the
   commands to open it. Merge / push / add remote are explicit buttons and CLI
   commands, approval-gated through the outbox. A merge conflict keeps the
   parent open, names the conflicting tasks and files, and lands in Needs you.
6. **Keep it tidy.** The dashboard shows active work and online workers by
   default, history one click away. Archive a finished project (it leaves the
   active view, the pool stops serving it, history stays). Cleanup previews
   per project and age, then applies, never deleting active work, unresolved
   decisions, referenced deliverables, or the only copy of a commit.
7. **See the numbers.** Metrics drill All projects → Project → PRD with one
   time range; totals agree at every level and between dashboard and CLI.

## Decisions taken (defaults the owner can revisit)

- Registry lives in the shared record (schema v5): `projects` + `settings`
  tables. `project.id` is the slug already stored in `tasks.project`, so all
  history attaches without rewriting rows. Every distinct `tasks.project` is
  registered on open (legacy, no path).
- One project per real path; ids are unique slugs; the name is display-only.
- Opening never moves, copies, or modifies the repo. Clone only writes into a
  directory that does not exist or is empty. New may also initialize Git in a
  non-empty folder that is not a repository (git init + one empty commit; the
  existing files are left untracked), and never in a folder that is or contains
  a repository, a registered project, or MAOP's own data.
- "Forget project" removes the registry entry only; MAOP never deletes a user
  checkout. Archive is reversible.
- The base is the committed HEAD of the project repo at release time; agents
  never see uncommitted changes (stated in the UI).
- Publishing the verified result as `refs/heads/maop/<prd-slug>-<id>` in the
  project repo is automatic (adds a ref only). Merge, push, and remote creation
  are explicit owner actions recorded in `external_actions`.
- Retention auto-apply is off unless the owner sets days (global or per
  project). Preview is always available.
- Metric time ranges: a task counts if created in range; runs (runtime, cost,
  tokens) and verifications count by their own `created_at`. A PRD includes its
  descendants once. A project = its PRDs + loose tasks; All = sum of projects.

## Work split

**Foundation (lead, before fan-out):** schema v5, `Project`/settings types,
Store registry methods, legacy registration, `@maop/core` `projects.ts` setup
rules (`previewProjectSetup`, `setupProject`, `repoStatus`), createTask fills
`scope.repo` from the project path. Tested.

Then four parallel agents in isolated worktrees, each owning new files and
touching shared files minimally:

| Agent | Phase | Owns |
|---|---|---|
| A | 1 | CLI `maop projects …`, `/api/projects*`, dashboard Projects view + header project filter, release-target preview + base pinning on release (CLI + dashboard New PRD), pool serving all active projects |
| B | 2 | branch/workspace per task from the pinned base, dependency commits made available downstream, integration branch + conflict handling, integrated-commit verification, result publication + PRD result panel (diff/commit/evidence/open), explicit merge/push/remote actions |
| C | 3 | dashboard active-by-default + history toggles, archive/unarchive semantics + controls, cleanup preview/apply by project and age (records, stale workers, workspaces + sizes, protections), retention config + loop |
| D | 4 | scoped metrics in core, `/api/metrics/scoped`, `maop metrics`, dashboard drill-down with consistent range and retention notice |

After merge: adversarial review of the integrated branch, fixes, full test +
typecheck + demo, and an end-to-end proof per phase ("What proves it works").

## Owner decisions (confirmed 2026-11-29)

- Verified code results are published automatically as a local `maop/…` branch.
- Clicking Merge / Push / Add remote is the approval; no second step in Needs you.
- `maop task rework <child>` may supersede a finished child (the one documented
  exception to "a terminal task never transitions again").
- New may initialize Git in a non-empty folder that is not a repository.

## Follow-ups

- **Self-hosting MAOP.** Today MAOP keeps its state (database, workspaces) in the
  folder it runs from, so it refuses to open `~/maop` as a project. Design, as its
  own piece of work, how MAOP's state moves out of the repo (e.g. `~/.maop`) and
  how the existing `~/maop/.maop` record migrates, so agents can work on MAOP
  itself. Not part of this milestone; think the solution through first.
