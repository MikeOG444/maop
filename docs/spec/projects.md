# Projects

This document is the normative specification for MAOP projects: the registry of repositories one orchestrator works in, how a project is set up (open, clone, create), what the owner sees before releasing a PRD into a project and the base that release pins, and which projects the worker pool serves. The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be interpreted as in RFC 2119. Requirement blocks are marked **[Implemented — v0.4]** when the current code satisfies them, or **[Defined — target v0.4]** when they specify behavior ahead of implementation. Sibling specs: task-records.md (the task scope a release writes), pool.md (the workers that serve projects), authority.md §3.3 (the project-membership claim guard), harness.md (the worker that consumes the pinned base).

**One implementation.** The CLI (`maop projects …`, `maop intake`, `maop task release`) and the dashboard API (`/api/projects…`, `/api/settings`, `/api/intake…`, `/api/tasks/:id/release`, `packages/orchestrator/src/api.projects.ts`) MUST call the same functions in `@maop/core`: `projects.ts` (setup rules), `project-ops.ts` (describe, relink, settings), `intake.ts` (intake, release target, release). Neither surface may re-implement a rule.

## 1. The registry

**[Implemented — v0.4]** Projects live in the shared record (schema v5, `packages/core/src/schema.ts`, tables `projects` and `settings`; `packages/core/src/registry.ts:ProjectRegistry`, reachable as `store.projects`). A project has an `id` (a lowercase slug), a display `name`, an absolute real `path` to its repository root or `null`, a `source` (`opened` | `cloned` | `created` | `legacy`), an optional `remoteUrl`, a `status` (`active` | `archived`), and an optional per-project `retentionDays`.

**[Implemented — v0.4]** A project's `id` MUST equal `tasks.project` for every task in it, so history recorded before the registry attaches unchanged. On open, the store registers every distinct `tasks.project` as a `legacy` project with `path = null` (`ProjectRegistry.registerLegacy`); `createTask` registers a project first named by a task the same way. The orchestrator API, the pool and the CLI also register `config.project`, so the configured project is listed before it has a task.

**[Implemented — v0.4]** At most one project per real path (unique index `idx_projects_path`). The name is display-only: renaming MUST NOT change the id or any record.

**[Implemented — v0.4]** A project with `path = null` has no repository: work released into it produces inline deliverables only. Giving it a repository later (relink, §2.4) keeps its id and every task.

## 2. Setup rules

**[Implemented — v0.4]** Every setup is previewed before anything touches disk (`previewProjectSetup(ctx, input)`, no side effects). The preview reports the resolved absolute path and where it came from (`given` or the Projects folder), the plain-language actions that will run, problems (each with a `hint` in the owner's terms), warnings, and — on a collision — a free `suggestion`. `setupProject` re-runs the preview and MUST refuse (`ProjectSetupError` carrying the preview) on any problem, so a stale preview can never overwrite something that appeared since.

### 2.1 Open

**[Implemented — v0.4]** Open registers an existing repository **in place**: it MUST NOT move, copy, or modify it. The path MUST exist, be a directory, and be the repository's top level (a path inside a repository is refused with a hint naming the root). A folder with a `.git` in any form (directory, gitfile, symlink) that Git cannot read is refused as `damaged-repo` (hint: check it with `git fsck` or repair it), never suggested for New. MAOP's own root (`maopRoot`, a folder holding `maop.config.json` or `.maop/maop.db`) or a folder containing the workspaces directory is refused as `contains-maop`. Warnings: no commits yet; uncommitted changes (agents work from committed history only); detached HEAD. Opening an already registered path selects that project and changes nothing.

### 2.2 Clone and create

**[Implemented — v0.4]** Clone writes `<dest>` or `<Projects folder>/<repo name>`; create writes `<dest>` or `<Projects folder>/<slug of name>`, runs `git init` and makes one empty commit so branches have a base. Both MUST write only into a directory that does not exist or is empty (create MAY also initialize a non-empty folder that is not yet a repository, leaving its files untracked). Nothing is ever overwritten: an occupied destination — including one that is already a registered project — is a `path-exists` problem with a free sibling (`<dest>-2`, `-3`, …) as the suggestion. Create MUST refuse a folder whose `.git` exists in any form but is not a readable repository (`damaged-repo`; its history may still be inside). Initializing in place previews exactly "Initialize Git in <path> and make an initial empty commit; your N existing file(s) stay untracked". A failed clone or create removes only what it made, and never anything a concurrent setup made: a clone goes into a fresh temp sibling `<parent>/.maop-clone-<rand>` and is renamed into place (a destination filled meanwhile is refused and only the temp clone deleted); create claims a missing folder with a non-recursive `mkdir` and claims `.git` with a non-recursive `mkdir` before `git init` (an `EEXIST` is a refusal), and cleanup removes only the folder or `.git` it claimed.

**[Implemented — v0.4]** A project MUST NOT live inside MAOP's workspaces directory or inside another registered project (`inside-workspaces`, `inside-project`; for clone/create the hint is "choose a folder outside <project>"), and a clone/create target MUST NOT contain a registered project (`contains-project`) or MAOP itself — its root, a folder with `maop.config.json` or `.maop/maop.db`, or its workspaces directory (`contains-maop`). The CLI and API pass `config.root` as `SetupContext.maopRoot`.

### 2.3 The Projects folder and the default project

**[Implemented — v0.4]** The Projects folder (`SETTING.PROJECTS_FOLDER`) is where clone and create go when no destination is given. It is stored absolute (`setProjectsFolder`); it need not exist yet and is created on first use; a file is refused. When it is unset and a command needs it, the problem says exactly how to set it (`maop projects folder <path>`, or Projects → Settings), and the CLI and dashboard first-run views suggest `~/Projects`.

**[Implemented — v0.4]** The default project (`SETTING.DEFAULT_PROJECT`, `setDefaultProject`) is what intake and the dashboard select when no project is named. It MUST name an active registered project; when unset or archived, `config.project` is used (`defaultProjectId`). Archiving the default project clears the setting.

### 2.4 Relink, rename, archive

**[Implemented — v0.4]** Relink attaches or replaces a project's repository path (`previewRelink` / `relinkProject`): the same checks as open (§2.1), plus the path MUST NOT be another project's. The project's own previous path never counts against it. A relink with unfinished work warns that those tasks were recorded against the old path.

**[Implemented — v0.4]** Which repository a task's code work belongs to (`GitDeliveries.repoProject`): the task's registered project, when it has a path and the task's `scope.repo` is empty, the project's current path, **or one of the project's earlier paths** (`ProjectRegistry.pathHistory`: the registered path and every relink, from the `project.registered` / `project.updated` events) that no other registered project lives at now. Such a task works, integrates and publishes in the project's current repository, so a relink never silently drops in-flight work out of integration and publication. A `scope.repo` naming any other repository is explicit: that work keeps the plain clone and is not integrated or published.

**[Implemented — v0.4]** Archive (`ProjectRegistry.archive`) removes a project from the active view and from the pool's served set (§4); every record stays and unarchive reverses it. Archive MUST be refused while the project has unfinished (non-terminal) tasks, with the count and what to do. Intake into an archived project is refused (§3.3).

## 3. Release target and base pinning

### 3.1 What the owner sees

**[Implemented — v0.4]** Before any release the owner sees the **release target** (`releaseTarget(store, projectId)`, read-only): the project (name, id, status), the repository path (or "no repository — inline deliverables"), the **base branch** and the **base commit** (short, full in the record), and — for every repository project — the notice that agents start from the committed base only and uncommitted changes are not visible to them. Uncommitted changes add a warning with their count; a detached HEAD adds a warning. The CLI prints it on every `maop intake` and `maop task release`; the dashboard shows it in New PRD and in a draft's Release dialog.

**[Implemented — v0.4]** A target is not releasable (`ok: false`, each problem with a hint) when the project is unknown (the hint lists the known projects), archived (hint: unarchive), its repository folder no longer exists or is no longer a repository root (hint: relink), or the repository has no commits (hint: commit something first).

### 3.2 What a release pins

**[Implemented — v0.4]** The base is the committed `HEAD` of the project repository **at release time**. A release MUST record it on the **root** task's scope as `scope.baseBranch` (the current branch; omitted when HEAD is detached) and `scope.baseCommit` (the full commit id), and MUST set `scope.repo` to the project's path at release time when the scope names none or names one of the project's earlier paths (a draft saved — and auto-filled — before a relink releases against the new repository, so base and repository always come from the same place; `GitDeliveries.currentRepo`). An explicit other repository is kept. The harness (task-records.md, harness.md) consumes exactly these keys. Children planned under the root inherit its project; they do not re-pin a base.

**[Implemented — v0.4]** The base is also recorded on the event that released the task: `data.release = { project, repo, baseBranch, baseCommit }` on `task.created` (released at intake) or on `task.revised` with `reason: "released"` (a draft released later).

### 3.3 Drafts and release

**[Implemented — v0.4]** `intakeDocument` (CLI `maop intake`, API `POST /api/intake`) resolves the project through the registry; an unknown id MUST be refused, listing the known projects. Without release (`--dispatch` / `release: true`) the task parks in `intake` as a **draft**: it records the project and pins **no** base. With release, intake MUST refuse an incomplete handoff (naming each gap) or a non-releasable target (§3.1), creating nothing.

**[Implemented — v0.4]** `releaseDraft` (CLI `maop task release <id>`, API `POST /api/tasks/:id/release`; preview via `--dry-run` / `GET /api/tasks/:id/release`) re-reads the target **now**, refuses when the task is not a root draft, its handoff has gaps, or the target is not releasable, and otherwise pins the base as of that moment (§3.2) on a traceable revision.

## 4. Pool scope

**[Implemented — v0.4]** The pool serves every **active** registered project (`WorkerPool.servedProjects()`, read fresh on every tick so a project added, archived or unarchived while the orchestrator runs takes effect without a restart). Demand is read across all projects (`demandSummary()` without a project). Spawned workers receive `--projects @active`: each poll re-reads the active projects and registers that set as `workers.meta.projects` (re-registering when it changes), so a project added while workers run is served by them at once, so the project-membership guard (authority.md §3.3) bounds every claim they make to it; a worker serving several projects claims without naming one. `--project <p>` and `--projects a,b` remain for hand-started workers with a fixed set; passing both `--project` and `--projects` is an error.

**[Implemented — v0.4]** An archived project gets no workers. Work still queued in an archived project (archive refuses unfinished work, so there should be none) MUST NOT be silently served: the pool reports it on `PoolStatus.unservable` and, once per task, as a note on the task record, naming the project and how to unarchive it.

## 5. Interfaces

| Surface | Operations |
|---|---|
| CLI | `maop projects [list] [--all]`, `show`, `open <path>`, `clone <url> [dest]`, `new <name> [--path]`, `folder [<path>\|--clear]`, `default [<id>\|--clear]`, `rename`, `relink`, `archive`, `unarchive` — every change previews first, `--dry-run` stops there, problems exit 1 with hints, `--json` for scripts. `maop intake --project`, `maop task release`. |
| API | `GET /api/projects[?all=1]` (repository status, unfinished tasks, PRD and draft counts), `GET /api/projects/:id`, `POST /api/projects/preview`, `POST /api/projects`, `PATCH /api/projects/:id` (`name`, `path` = relink with `dryRun`, `retentionDays`), `POST /api/projects/:id/archive` (409 with the reason while work is unfinished), `/unarchive`, `GET`/`PUT /api/settings`, `GET /api/release-target?project=`, `POST /api/intake/preview`, `POST /api/intake`, `GET`/`POST /api/tasks/:id/release`. Bodies are validated (zod); refusals are JSON `{ error, problems: [{ code, message, hint? }] }`. `/api/board`, `/api/tasks`, `/api/prds` and `/api/attention` accept `?project=` (empty = all projects). |
| Dashboard | Projects tab (cards, first-run Projects folder prompt, Add project with live preview, settings, rename / relink / archive), the header project filter (`localStorage` key `maop.project`, `''` = all), PRDs → New PRD and draft Release with the release target. |
