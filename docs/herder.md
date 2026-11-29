# Using herder with MAOP

[herder](https://herder.sh/) ([github.com/herder-sh/herder](https://github.com/herder-sh/herder), Apache-2.0) is a per-machine daemon that keeps coding agents — Claude Code, Codex, Cursor, OpenCode — running across all of your accounts and machines: it drives each vendor's unmodified CLI, fails over to another account when a usage limit is hit, journals every session, and gives humans remote approval surfaces (TUI over SSH, Mac/iPhone apps, Slack/Telegram bots).

MAOP uses herder as an **optional execution and supervision layer under the worker harness**. The orchestrator never talks to herder; only the harness's `herder` runner does, through herder's scriptable CLI.

## What herder adds

| Without herder (`claude` runner) | With herder (`herder` runner) |
| --- | --- |
| One Anthropic account; run dies on usage limits | Automatic failover across accounts; waits for reset when all are capped |
| Session lives and dies with the worker process | Daemon-hosted sessions with an append-only journal; optional hub backup/takeover |
| Approvals only via the MAOP dashboard | Also via herder's TUI, Mac/iPhone apps, Slack/Telegram |
| One machine | Paired daemons across machines |

## Setup

```bash
curl -fsSL https://herder.sh/install | sh
```

```bash
herder service install
```

```bash
herder doctor
```

Then start a worker with the herder runner:

```bash
npm run worker -- --runner herder --roles implementer,tester
```

The harness detects `herder` on `PATH` and verifies `herder doctor` passes before accepting assignments; otherwise it refuses to start with the herder runner (it never silently falls back).

## How the runner maps a task to herder

```bash
# stdin = role instructions (delimited) + the full task handoff prompt;
# the branch is the task's pinned scope.branch, or task/<id> when none is pinned
id=$(printf '%s' "$ROLE_INSTRUCTIONS_AND_PROMPT" | herder session new --repo "$WORKSPACE" --mode auto-edit --branch "$BRANCH")
herder session wait "$id" --timeout "$TIMEOUT_S" --json
# exit 0 = idle/done · 2 = needs a human · 3 = error · 4 = timeout
herder session archive "$id"   # every path except exit 2 (see table below)
```

Exit-code contract (what `herder.ts` actually does):

| `wait` result | MAOP effect | session |
| --- | --- | --- |
| 0 (done) | outcome read from `.maop/outcome.json` in the workspace and reported via the fenced write | archived |
| 2 (needs a human) | `awaiting_approval` outcome → pending decision in the MAOP inbox | **kept alive** so a human can answer it in herder's own TUI/apps |
| 3 (error) | `failed` outcome — consumes the attempt; the store retries with backoff, and the task fails permanently on the last attempt | archived (best-effort) |
| 4 (timeout) | the worker **releases the claim**: the task requeues immediately and the attempt is NOT consumed | archived (best-effort) |

- Because herder has no system-prompt flag, the role's instructions and boundary are **prepended to the piped prompt**, clearly delimited, so herder-run agents keep their role specialization.
- The herder **session id is recorded on the claim** in the shared task record as early as possible — for audit and so a human can find (and archive) the session. Retries do **not** resume it: every attempt starts a fresh session.
- On **abort** (lease lost, worker shutdown) the runner best-effort archives the session before surfacing the error, so a daemon-hosted session cannot keep editing the shared per-task workspace while a requeued attempt works in the same checkout. If archiving fails (e.g. the daemon is unreachable), the orphaned session stays visible in herder's own UI — archive it there.
- **Escalations (exit 2):** answering in the MAOP dashboard is NOT wired to herder. Answer the session in herder's own TUI/app first; then approve the pending decision in the MAOP inbox to unblock the task. The next attempt starts a **fresh** herder session from the task record (plus any saved checkpoint) — it does not resume the escalated one, so archive the old session in herder once it is answered.
- **Timeouts (exit 4)** map to a released claim: the task requeues without burning an attempt. Checkpoints saved by earlier runs are re-offered to the next attempt, but a timed-out run itself contributes no new checkpoint (the outcome file is only read on exit 0). A task that times out forever will requeue forever — size `timeout_minutes` accordingly.

## Caveats

- herder is **pre-1.0** (breaking-change warnings in its README). Pin the version with `HERDER_VERSION` when installing, and treat the runner as best-effort until herder stabilizes.
- Platforms: Linux x86_64/arm64 and Apple-silicon macOS. No Windows.
- The daemon's own config (`daemon.toml`) and internal protocol are not public API; MAOP only uses the documented `herder session` CLI with `--json`.
- Provenance: the herder-sh GitHub org is anonymous and unaffiliated with the agent vendors. Review the source or pin a release you have inspected if that matters for your deployment.
- Workers running under herder also receive herder's own MCP task tools (spawn/escalate/…). Policy: MAOP owns **inter-task** dispatch; herder's spawn tools may be used by a role for **intra-task** sub-agents only. Role instructions in the catalog state this.
