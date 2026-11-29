# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately via GitHub security advisories ("Report a vulnerability" on the repository's Security tab) rather than public issues. You should receive a response within a week.

## Threat model notes for operators

- **The API and dashboard have no authentication** and bind to `127.0.0.1` by design. If you expose them beyond localhost, put your own authenticating proxy in front. Anyone who can reach the API can approve decisions.
- **Task specs and skill content become agent prompts.** Treat the task record as a prompt-injection surface: anyone who can create tasks can influence what worker agents do within their role's tool allowlist. Keep role tool allowlists tight, and use the approval gate (`awaiting_approval`) for anything consequential.
- **Skills are curated, not audited.** `maop catalog vendor` fetches third-party repos at pinned commits. Review vendored `SKILL.md` content before workers load it, prefer upstream originals over mirrors, and re-review when bumping pins. See docs/catalog.md.
- **Workers execute real tools** (editing files, running commands) inside per-task workspaces under `.maop/workspaces`. Run workers under an OS user whose permissions match what you'd grant the roles they advertise.
- **herder runner**: herder is a third-party pre-1.0 daemon from an anonymous maintainer (Apache-2.0). Pin its version and review its source if your deployment warrants it. See docs/herder.md.
