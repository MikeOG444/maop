# The Role Catalog

The catalog is how MAOP implements guiding principle 5: *specialization comes from
the assignment*. A worker is generic; it becomes a planner, implementer, or
verifier by loading an approved role configuration at claim time. This document
covers how roles are defined and versioned, how the skill registry works, and how
pinning and vendoring keep what runs identical to what was reviewed.

## Layout

```
catalog/
  roles/
    <name>/
      role.yaml          # the role's configuration (snake_case accepted)
      instructions.md    # the role's system-prompt instructions
  skills/
    registry.json        # curated skill entries (SkillRegistryEntry[])
    vendor/
      <skill-name>/      # the vendored copy workers actually receive
```

The directory is plain files on purpose: roles are reviewed in pull requests like
any other code, and the diff of `role.yaml` + `instructions.md` *is* the change to
the role.

## Roles

A role declares what it **owns**, what it **contributes** to, and what it
**hands off** — plus the runtime envelope the harness enforces: model, max turns,
timeout, budget, permission mode, tool allowlist, skills, and MCP references.

```yaml
name: implementer
description: Implements scoped code changes on the task branch
owns: [code-changes]
contributes: [tests]
hands_off: [verification, deployment]
model: sonnet
max_turns: 80
timeout_minutes: 45
permission_mode: acceptEdits
verify_role: verifier
tools:
  allowed: [Read, Edit, Write, Bash, Grep, Glob]
skills:
  - name: test-driven-development
    source: https://github.com/obra/superpowers
    path: skills/test-driven-development
mcp: []
```

`instructions.md` is the behavioral half: what the role does, the scope-mismatch
rule, the approval rule, checkpointing guidance, and the outcome protocol. The
harness loads it as the agent's instructions and appends the outcome JSON schema.

The repo ships eight flagship roles: `planner`, `implementer`, `verifier`,
`tester`, `security-reviewer`, `researcher`, `tech-writer`, and `devops`.
`maop init` scaffolds a minimal three-role catalog (planner, implementer,
verifier) into fresh projects.

### Versions and pins

A role's **version is the sha256 of the raw bytes of `role.yaml` +
`instructions.md`**. Any edit — a single word in the instructions — produces a new
version. There is no version field to forget to bump.

Pins gate dispatch. A pin is an approval recorded in the shared record
(`role_pins`) via `maop roles pin <name>`. When routing a task to its role, the
orchestrator compares the pin against the catalog's current content-hash
version: if a pin **exists** for the role and it differs from what is on disk,
the task is **not dispatched** — it stays in `tasked`, and an advisory note is
recorded once per task+role (`role <name> version <cur> is not the approved
pinned version <pin>`). When **no** pin exists, the role is unrestricted and
dispatch uses the current on-disk version. Editing a pinned role therefore
holds its tasks until someone re-approves the new version with
`maop roles pin <name>`.

The claim always records the role name *and* version, so the task record says
exactly which configuration acted, and an old record can be audited against the
exact instructions its worker ran under. `GET /api/roles` (and the dashboard's
Roles view) reports `pinned: true` only when the pin matches the current
version.

## The skill registry

`catalog/skills/registry.json` is the curated menu of skills, each entry:

| Field | Meaning |
| --- | --- |
| `name` | Registry identity; also the vendor directory name |
| `source` | Git URL of the upstream repo |
| `path` | Directory of the skill inside the repo (`''` = repo root) |
| `pin` | Commit SHA, or `null` until pinned |
| `trust` | `official` (vendor-maintained), `community`, or `local` |
| `roles` | Role names the entry is curated for |
| `why` | Why it earned a place in the catalog |
| `discoveredFrom` | Where it was found (e.g. `VoltAgent/awesome-agent-skills`) |

The registry is the menu; a role's `skills:` list in `role.yaml` is its default
loadout. Niche skills (e.g. `mcp-builder`) stay registry-only and are added to a
role per-project when the work calls for them.

The seed registry was curated from
[VoltAgent/awesome-agent-skills](https://github.com/VoltAgent/awesome-agent-skills)
and [awesomeskill.ai](https://awesomeskill.ai/), with each repo path verified
against the upstream tree.

## Pinning, vendoring, and what workers get

Three steps separate "a skill exists on GitHub" from "a worker runs it":

1. **Pin** — `maop catalog pin` resolves each entry's current upstream HEAD
   (`git ls-remote`) and records the commit SHA in `pin`. An unpinned entry means
   "whatever upstream is today", which is exactly the property the shared record
   exists to eliminate; `maop catalog audit` flags it.
2. **Vendor** — `vendorSkill` fetches the pinned commit (shallow, by SHA) and
   copies only the entry's `path` subtree into `catalog/skills/vendor/<name>/`.
   The vendored copy is committed to *your* repo: reviewable in a PR, diffable on
   update, immune to upstream force-pushes and deletions.
3. **Install** — when the harness prepares a workspace,
   `installSkillsIntoWorkspace` copies each of the role's vendored skills into
   `<workspace>/.claude/skills/<name>/`. Workers never fetch from the network at
   run time; a skill without a vendored copy is simply skipped.

Re-vendoring after moving a pin is deliberate and shows up as a diff of the
vendored files — upgrading a skill is a reviewed change, like upgrading a
dependency with a committed lockfile.

## Auditing and scanning

`maop catalog audit` (backed by `auditCatalog`) reports:

- registry entries with no pin;
- registry entries with no vendored copy, or a vendored copy missing `SKILL.md`;
- roles referencing skills that are not in the registry;
- roles missing `instructions.md`.

**Curated is not audited.** The registry records provenance and trust tier, but
nobody has security-reviewed these skills for your threat model. A skill is prose
instructions an agent follows with the role's tool authority — treat it like a
dependency with code execution:

- **Scan before vendoring.** Read the `SKILL.md` and every script in the subtree
  at the pinned commit. Look for instructions that exfiltrate data, fetch and run
  remote code, or steer the agent outside its task scope.
- **Prefer upstream originals over mirrors.** A mirror of a popular skill is the
  classic place to hide a modified instruction. `trust: official` is reserved for
  repos maintained by the skill's vendor.
- Review vendored diffs in PRs like code, because that is what they are.
- The role's tool allowlist and permission mode are the backstop: a read-only
  verifier role cannot edit files no matter what a skill suggests.

## CLI summary

```
maop roles                   # roles with content-hash versions and pin status
maop roles pin <name>        # approve the current role version for dispatch
maop catalog list            # skills with trust level, roles, and pin status
maop catalog pin [name]      # resolve pins (commit SHAs) for one or all unpinned skills
maop catalog vendor [name]   # fetch pinned skills into catalog/skills/vendor/
maop catalog audit           # flag unpinned or otherwise risky catalog entries
```

`maop catalog ...` manages the **skill registry** only; **role versions** are
listed and pinned with `maop roles` / `maop roles pin <name>`.
