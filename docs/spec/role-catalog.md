# Role Catalog

This document is the normative specification for the MAOP role catalog: how a role is declared, versioned, approved, and pinned; how its skills are pinned and vendored; how its boundary (owns / contributes / hands_off) and capability requirements are carried into execution; and how workers qualify for a role or resume another worker's progress. It makes guiding principle 5 ("Specialization comes from the assignment") precise. The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be interpreted as in RFC 2119. Requirement blocks are marked **[Implemented — v0.2]** or **[Implemented — v0.3]** when the current code satisfies them (the tag names the release that shipped the behavior), or **[Defined — target v0.3]** when they specify behavior ahead of implementation. Sibling specs: task-records.md, state-machine.md, authority.md, harness.md, execution.md.

## 1. The role configuration record

**[Implemented — v0.2]** A role is a directory under `<catalogDir>/roles/<name>/` containing exactly two authored files:

- `role.yaml` — the declarative configuration, validated against `RoleConfigSchema` (packages/core/src/types.ts:RoleConfigSchema).
- `instructions.md` — the role's Markdown instructions. It MAY be absent; absence is reported as a warning by `maop catalog audit` (packages/catalog/src/skills.ts:auditCatalog), not an error.

`role.yaml` MUST parse as YAML and validate against the schema after snake_case normalization: the keys `max_turns`, `hands_off`, `verify_role`, `timeout_minutes`, `max_budget_usd`, and `permission_mode` are mapped to their camelCase schema names (packages/catalog/src/roles.ts:loadRole); every other accepted key is single-word. The directory name is the role's catalog identity: loading rejects a role whose `name:` field differs from its directory name, so two names can never refer to one configuration (packages/catalog/src/roles.ts:Catalog.reload).

The validated configuration carries:

| Field | Meaning | Default |
| --- | --- | --- |
| `name`, `description` | Identity and one-line purpose | — / `''` |
| `owns`, `contributes`, `hands_off` | Boundary declaration (§2) | `[]` |
| `model` | Model alias or full name passed to the runner | unset (runner default) |
| `max_turns`, `timeout_minutes`, `max_budget_usd` | Execution limits (§3.2) | 60 / 30 / unset |
| `permission_mode` | Runner permission mode | `acceptEdits` |
| `verify_role` | Role that verifies this role's deliveries | `verifier` |
| `tools.allowed`, `tools.disallowed` | Tool allow/deny lists (§3.1) | `[]` / `[]` |
| `skills` | Skill references: `name`, `source`, `path`, `pin`, `trust`, `note` (§6) | `[]` |
| `mcp` | MCP connector references: `name`, `command`, `args`, `url`, `note` (§3.3) | `[]` |

`instructions` is not authored in `role.yaml`; it is loaded from `instructions.md` and attached to the config at load time.

## 2. Ownership, contributions, and handoffs

**[Implemented — v0.2]** `owns`, `contributes`, and `hands_off` are lists of free-form boundary tags (e.g. `code-changes`, `verification`, `decomposition`). Their semantics:

- **owns** — deliverable classes this role is accountable for producing. Work of an owned class assigned to this role proceeds without handoff.
- **contributes** — classes the role may produce as a secondary part of an owned deliverable (an implementer contributing `tests`), without becoming accountable for them as standalone tasks.
- **hands_off** — classes the role MUST NOT perform even when the task seems to require them. Encountering such work mid-task is a boundary hit, not an invitation.

Enforcement today is an instructions-level contract with a recorded escape, not a mechanical gate:

- The harness appends the boundary to every run's system prompt — `buildSystemPromptAppend` (packages/harness/src/prompt.ts) renders "You own: … You hand off: …" plus the rule to stop, save progress, and finish with status `scope_mismatch` rather than widen the scope. The Claude runner delivers this as a true system-prompt append; the herder runner, which has no system-prompt flag, delivers it as a delimited `<role-instructions>` block at the top of the piped prompt (packages/harness/src/runners/herder.ts:HerderRunner.run).
- The escape is the `scope_mismatch` outcome status (packages/core/src/types.ts:WorkerOutcomeSchema). A worker that reports it MUST include saved progress (checkpoint) and notes describing the boundary; the store then routes the affected work back through planning while the original assignment retains its scope — the `scope_mismatch` branch of `Store.completeExecute` (packages/core/src/store.ts:completeExecute) sets the task to `planning` and refunds the attempt inside the fenced write; the orchestrator plays no part in it (see state-machine.md).
- Routing itself keys on the task's explicit `role` field, not on tag matching: the dispatcher sends a task with a valid role to that role and a task with no or unknown role to planning (packages/orchestrator/src/orchestrator.ts:Orchestrator.tick). The planner chooses child roles by name with no mechanical or prompt-level view of the boundary tags: `buildPrompt` includes no catalog or `owns` listing for planning assignments, the system-prompt append carries only the acting role's own boundary (packages/harness/src/prompt.ts:buildPrompt, buildSystemPromptAppend), and the planner has no store or catalog access — in v0.2 nothing carries `owns` to the component that assigns roles.

**[Defined — target v0.3]** Boundary tags become a checked vocabulary:

- Each project MUST maintain one tag vocabulary across its catalog. `maop catalog audit` MUST warn when a tag appears in exactly one role's lists (a tag nobody else owns or hands off conveys no boundary) and when two roles both declare `owns` for the same tag without a note resolving precedence.
- The planner role MUST assign each child task a role whose `owns` covers the child's primary deliverable class, and MUST record that class in the child's spec (field defined in task-records.md) so verifiers and auditors can check the match after the fact. The planning prompt MUST therefore include each catalog role's `owns` / `contributes` / `hands_off` declarations (a `buildPrompt` change) — the planner has no other view of them (§2).
- Enforcement of the boundary during execution remains contractual (prompt + `scope_mismatch`); MAOP does not attempt to classify an agent's actions against tags at runtime. The mechanical guarantees stay where they are enforceable: tool lists (§3), scoped grants (authority.md), and the fenced write path (execution.md).

## 3. Required capabilities

### 3.1 Tools

**[Implemented — v0.2]** `tools.allowed` and `tools.disallowed` are tool-name lists handed to the runner. The Claude runner enforces them natively: it passes them as `allowedTools` / `disallowedTools` to the Agent SDK together with `permissionMode`, and passes `settingSources: []` so no local Claude settings widen the surface (packages/harness/src/runners/claude.ts:ClaudeRunner.run). An empty `allowed` list means no allowlist restriction (SDK default toolset), not "no tools".

**[Implemented — v0.2]** The herder runner CANNOT enforce tool lists: herder sessions run with herder's own `--mode auto-edit` and the role's tool lists, permission mode, model, and max_turns are not transmitted (packages/harness/src/runners/herder.ts). Only the instructions and boundary ride in the prompt. The mock runner executes nothing, so enforcement is moot.

**[Defined — target v0.3]** Because enforcement is runner-dependent, the gap MUST be declared rather than silently absorbed:

- A role MAY declare `enforcement: required` (default `advisory`). `required` states that the role's tool lists, permission mode, and budget limits are part of its safety case, not merely guidance.
- A conformant runner MUST report, per capability class (tools, permission mode, turn/budget limits, MCP), whether it enforces it natively. The worker records this in its registration `meta` (packages/core/src/types.ts:WorkerInfo).
- A worker whose runner does not enforce a capability class MUST drop every `enforcement: required` role from its requested role set at startup (the same filter as `Worker.eligibleRoles`, packages/harness/src/worker.ts), logging the reason. With no enforcing worker online, the existing capability-blocker path (§7) surfaces the gap on the task instead of running it weakened.
- A runner that cannot enforce but does run an `advisory` role MUST still deliver the full instructions and boundary in the strongest channel it has (system prompt if available, otherwise a delimited prompt block, as the herder runner does today), and the run record MUST carry the runner kind (`usage.runner`) so the audit trail shows which enforcement regime produced each delivery.

### 3.2 Model and limits

**[Implemented — v0.2]** `model`, `max_turns`, `max_budget_usd`, and `permission_mode` are enforced by the Claude runner via SDK options. Runner-native `timeout_minutes` enforcement is per-runner: the Claude runner starts its own timer at `timeoutMs` and aborts, producing a `failed` outcome (`timeout after <ms>ms`) handled by the store's retry/backoff (packages/harness/src/runners/claude.ts:ClaudeRunner.run); the herder runner delegates to `herder session wait --timeout` with a CLI kill at `timeoutMs` + 30s, converting a timeout into a claim release so the attempt is not consumed (packages/harness/src/runners/herder.ts:HerderRunner.run); the mock runner ignores `timeoutMs` entirely (packages/harness/src/runners/mock.ts:MockRunner.run).

**[Implemented — v0.3]** The worker backstops `timeoutMs` with its own timer, so a runner that ignores the timeout cannot run unbounded: `Worker.tick` wraps every `runner.run` in `runWithBackstop` (exported from packages/harness/src/worker.ts, re-exported from packages/harness/src/index.ts), which arms a timer at `timeoutMs` + the runner's declared `overheadMs` + `BACKSTOP_GRACE_MS` (30 s), clamped to the 32-bit `setTimeout` maximum of 2³¹−1 ms (Node clamps larger delays to 1 ms, which would fire the backstop instantly), and races the runner's promise against it, so even a runner whose promise never settles cannot wedge the worker. `Runner.overheadMs` is the runner's declared worst-case non-execution overhead: the herder runner declares 120 s, sized to its session-new (60 s), wait-kill headroom (30 s), and archive (~20 s) budgets, so its native exit-4 timeout-release — which refunds the attempt by design — wins the race against the backstop; a runner that declares no overhead (Claude, mock) gets the bare 30 s grace, which still lets the Claude runner's own timer fire first at `timeoutMs` and keep its documented `failed` outcome; the mock runner, which enforces nothing, is now bounded. When the backstop fires it resolves a `failed` outcome noting `worker backstop timeout after <ms>ms` *before* firing the abort through the same `AbortController` the worker uses for lease loss and shutdown (those aborts propagate unchanged), so the backstop outcome deterministically supersedes whatever the runner produces afterwards, and a late settlement or rejection is swallowed. The timer is armed only after `runner.run` has been invoked successfully, so a synchronously throwing runner leaks no timer. Run provenance survives: the worker's existing `usage.runner` fallback stamps backstop outcomes too (harness.md §7.2).

### 3.3 MCP references

**[Implemented — v0.2]** `mcp` entries validate against `McpRefSchema` (name, optional command/args/url, note) and are recorded as part of the role's content-hashed version, but no runner materializes them: the harness does not wire MCP servers into the run.

**[Defined — target v0.3]** The Claude runner MUST materialize each `mcp` entry as an SDK MCP server definition (command+args or url) scoped to the run's workspace, and MUST treat a reference it cannot start as a readiness blocker (release the claim with a recorded blocker, do not run degraded). Runners that cannot attach MCP servers MUST treat `mcp` as an unenforceable capability class under §3.1. Only connector references approved in the catalog may appear; a task cannot add MCP servers (scoped authority — authority.md).

## 4. Role versioning

**[Implemented — v0.2]** A role's version is the lowercase hex sha256 over the raw bytes of `role.yaml` followed by the raw bytes of `instructions.md` (a missing instructions file hashes as zero bytes), computed in `loadRole` (packages/catalog/src/roles.ts). Any edit to either file — including whitespace — produces a new version. The version is computed from bytes, not from the parsed config, so normalization and schema defaults can change in code without silently re-versioning every role.

The version travels with the work: the worker sends its catalog's current version per role when claiming (`roleVersions` in `claimNext`, packages/core/src/store.ts:Store.claimNext), the claim row stores it (`Claim.roleVersion`), the run telemetry stores it (`RunRecord.roleVersion`), and the prompt tells the agent which version it is acting as (packages/harness/src/prompt.ts:buildPrompt). The shared record therefore says exactly which configuration acted — the review test of principle 5.

**[Defined — target v0.3]** Vendored skill bytes join the hash: a role's version MUST additionally cover the vendored content of each skill it declares (the sha256 of the vendored tree, in declaration order), so swapping a skill's vendored copy without touching `role.yaml` can no longer leave the role version unchanged. Until then, skill provenance is carried by the registry pin (§6) rather than the role version.

## 5. Approval and pinning of role configurations

**[Implemented — v0.2]** Approval is recorded in the shared record, not in the catalog files. The `role_pins` table (packages/core/src/schema.ts) maps role name → approved version, with `approved_by` and `approved_at`. `maop roles pin <name> [--by who]` (packages/cli/src/commands/roles.ts:cmdRoles) upserts the pin at the catalog's current version via `Store.pinRole`; `maop roles` lists each role with `pinned: yes / no / stale (<hash>)`.

Dispatch gates on the pin: during routing, a task whose role has a pin that does not match the catalog's current content-hash version is held in `tasked` — the role was edited after approval — and the orchestrator records one note explaining that re-approval with `maop roles pin <name>` is required (packages/orchestrator/src/orchestrator.ts:Orchestrator.tick and `notePinMismatch`). The hold is release-free and idempotent: the task simply never transitions to `ready` until the pin matches again. A role with **no** pin is unrestricted — unpinned means unreviewed-but-dispatchable.

**[Implemented — v0.3]** Claiming gates on the pin too: inside the `claimNext` transaction, a candidate whose claim role (planning → `planner`; verify step → `task.verifyRole`; otherwise `task.role`) is pinned is claimable only when the worker's reported version (`ClaimRequest.roleVersions[role]`, built by `Worker.tick` from its loaded catalog) is present and equal to the pinned version; a mismatching candidate is skipped rather than errored, so other candidates stay claimable. Full semantics in task-records.md §5.2.

**[Implemented — v0.3]** A worker that cannot report the approved version does not claim pinned work: a worker reporting *no* version for a pinned role is ineligible exactly like one reporting a different version, never assumed to run the approved one. `claimEligibility` (packages/core/src/eligibility.ts) gives it its own reason, `version_unreported`, because its fix differs: the worker predates version reporting (workers register `meta.roleVersions` since v0.3, `Worker.run`) and needs a restart on the current harness, or an upgrade. When that is what blocks a claimable job (every online worker that could otherwise take it reports no version: `explainWaiting`), the system says `Worker needs restart or upgrade to report its role version`:

- on the task: `GET /api/tasks/:id` returns it as `waitingOn: { message, workers }`, the dashboard shows it as a Waiting banner on the task, and the orchestrator appends it once as a `note` naming the workers (`Orchestrator.tick`, step i);
- on the worker: `GET /api/workers` adds `needsUpgrade: { message, roles }` for each worker that runs a pinned role without reporting its version, shown in the dashboard's Workers view and in the `note` column of `maop workers`.

**Upgrade check (projects that pin roles).** After upgrading MAOP, restart every hand-started worker; pool workers are replaced by the pool as they idle out. The check, covered by packages/orchestrator/src/upgrade.test.ts: with a pinned role and a worker registered without versions, the waiting job is not claimed by it and both messages appear; a restarted worker re-registers under the same id with the pinned version and claims the job, recording that version on its claim; and with the pool enabled, the old worker counts as no capacity, so the pool starts a replacement that reports the version and takes the job.

**[Defined — target v0.3]** Projects choose their floor: a project policy flag `require_pinned_roles` (default `false`, stored with project policy — authority.md §5.7) makes a missing pin equivalent to a stale pin: the task holds in `tasked` with a recorded note until someone approves the version. Pinning a role version is an approval of its entire content hash — instructions, boundary, tool lists, skills, and MCP references together — so pin approval SHOULD be reserved to the project actors authorized to grant capabilities (authority.md). Re-pinning MUST NOT retroactively alter records: claims and runs keep the version that actually ran.

## 6. Skill pinning and vendoring

Full operational detail lives in docs/catalog.md; this section states the contract. The implementation is packages/catalog/src/skills.ts.

**[Implemented — v0.2]**

- The registry (`catalog/skills/registry.json`, loaded by `loadSkillRegistry` against `SkillRegistryEntrySchema`) is the curated set of skills. Every entry carries `name`, git `source`, in-repo `path`, `pin`, `trust`, the `roles` it is curated for, and provenance (`why`, `discoveredFrom`).
- **Pin-by-commit**: a pin MUST be a full 40-character lowercase hex commit SHA (`resolveSkillPin` resolves the source's current HEAD via `git ls-remote`). `null` means unpinned; `maop catalog audit` flags every unpinned entry and exits non-zero.
- **Vendoring is curation, not runtime download**: `vendorSkill` fetches the pinned commit (shallow, into a temp checkout) and copies only the entry's `path` subtree into `catalog/skills/vendor/<name>/`, excluding `.git`. What runs is exactly what was reviewed at vendoring time. `installSkillsIntoWorkspace` copies vendored skills a role declares into `<workspace>/.claude/skills/` before the run; a skill with no vendored copy is skipped, never fetched on the fly. A failed install is non-fatal to the run (packages/harness/src/worker.ts).
- **Hardened fetch**: every field that reaches the filesystem or a git invocation is validated twice (schema load and use site): names are single path segments, sources are plain `https://` / `ssh://` / scp-like URLs (no local paths, no `ext::` or other helper transports; git runs with `protocol.ext.allow=never`), paths are relative with no `..`, and every computed destination is asserted to stay inside its base directory. `--` separates positional git arguments from options so no field can parse as a flag.
- **Trust tiers**: `official` (published by the organization whose tool or platform the skill targets), `community` (third-party), `local` (authored in this repository). The tier is recorded on both the registry entry and the role's `SkillRef`; in v0.2 it informs curation and audit output but gates nothing mechanically.

**[Defined — target v0.3]** Trust tiers gain teeth: a project policy `min_skill_trust` per role or catalog-wide MAY require a minimum tier, enforced by `maop catalog audit` and checked at dispatch alongside the role pin gate (§5). Re-vendoring at a new pin is a role-affecting change once §4's vendored-bytes hashing lands, and therefore requires re-pinning affected roles.

## 7. Worker qualification

**[Implemented — v0.2]** Qualification is declaration intersected with the catalog, checked again at claim time:

- A worker starts with an explicit role declaration: `maop-worker --roles a,b` (packages/harness/src/main.ts); the set is registered on the worker row (`WorkerInfo.roles`) together with its runner kind, and kept live by heartbeats. Since v0.3 the worker pool issues the same declaration automatically for the workers it spawns (`--roles` from `config.pool.roles`, `'all'` expanding to every catalog role — pool.md §3); qualification is unchanged either way.
- Its effective set is `requested ∩ catalog` — `Worker.eligibleRoles` drops (with a one-time log) any requested role absent from the catalog. The planner role name (`PLANNER_ROLE`, packages/core/src/types.ts) is always admitted to the requested set so planning claims can be taken, but readiness still requires the catalog entry: a claim whose role is missing from the catalog is released, not run.
- Runner availability is part of qualification: each runner implements `available()` (SDK importable + credentials for `claude`; `herder doctor` passing for `herder`), checked at worker startup.
- Claim eligibility is state- and role-based (packages/core/src/store.ts:Store.claimNext): `ready` tasks match the worker's roles against `task.role`, `planning` tasks require the planner role, `delivered` tasks match against `task.verifyRole`. The claim records agent, role, and role version; the partial unique index on active claims makes double-claims impossible.
- When a routed task has no online worker whose declared roles include its role, the orchestrator records a capability-blocker note once per task+role and leaves the task queued in `ready` (packages/orchestrator/src/orchestrator.ts:noteCapabilityBlocker) — the routing-table row "valid assignment, no eligible runtime".

**[Defined — target v0.3]** The capability blocker check widens from role names to capability classes: a worker's registration `meta` carries its runner's enforcement profile (§3.1), and the orchestrator's blocker note MUST distinguish "no worker declares this role" from "workers declare it but none can enforce its required capabilities". Escalation timing for a standing blocker follows project policy (state-machine.md).

## 8. Resume: how a replacement continues the work

**[Implemented — v0.2]** Resume is built on checkpoints fenced by claim tokens, not on runner memory:

- Only the current active claim holder may write a checkpoint: `Store.saveCheckpoint` verifies the token against an unexpired active claim inside the transaction. One checkpoint is kept per task+step; a completed step deletes its obsolete checkpoint.
- A claim expires when its lease lapses; the worker renews at a third of the lease and aborts the run the moment renewal fails — a lost lease means a replacement may already hold a fresh claim (packages/harness/src/worker.ts). Late outcomes from stale claims are rejected by the fenced `completeStep` write (execution.md).
- The replacement receives the saved checkpoint in its assignment (`Assignment.checkpoint`, populated by `claimNext`) and the prompt instructs it to reuse completed results instead of redoing them (packages/harness/src/prompt.ts). Rework attempts additionally receive prior deliveries and verification feedback.
- Runner session ids are recorded for audit and manual resume: the runner reports its session as early as possible (`onSession` → `Store.setClaimSession`), and the id lands on the claim and the run record (`Claim.sessionId`, `RunRecord.sessionId`, `UsageSchema.sessionId`). In v0.2 a new attempt always starts a fresh runner session; the recorded id tells a human (or herder's own UI) where the previous session lives.

**[Defined — target v0.3]** A runner MAY resume its own recorded session for a retry on the same runtime, but the shared record stays authoritative: the resumed session MUST be given the current task revision, claim, and checkpoint, and its writes are fenced by the new claim token exactly as a fresh session's would be. The portability test (docs/guiding-principles.md) is the conformance bar: stopping after a checkpoint and resuming on a different runtime with the pinned role and the shared record alone MUST reproduce the ability to explain prior decisions and deliver verifiable evidence.

## 9. Open questions

1. Whether `verify_role` belongs in the role config at all, or should move to project policy: a role choosing its own verifier sits awkwardly with verifier independence (authority.md).
2. Whether the boundary-tag vocabulary (§2) should be declared in a per-project file the audit validates against, or inferred from the union of role declarations.
3. Whether `local`-trust skills should bypass vendoring (they already live in the repository) or be vendored anyway for uniform provenance hashing under §4.
