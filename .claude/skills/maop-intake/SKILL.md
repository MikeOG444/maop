---
name: maop-intake
description: Feed a PRD, spec, or scoped document into MAOP as a task. Use when the user wants to intake, dispatch, or orchestrate work from a document, or mentions bringing a doc into maop.
---

# MAOP intake interview

Turn a document into a well-specified MAOP task through a short conversation,
then hand it to the planner. See docs/intake.md for the philosophy.

## Steps

1. **Read the document** the user points at. Note what it already answers:
   outcome, owner, acceptance criteria, scope, priority. Do not re-ask those —
   surface them ("the doc says done means X, owned by Y — correct?").

2. **Interview conversationally** — one short round, not an interrogation.
   Cover only the gaps:
   - **Outcome**: what does done mean, in prose a stranger could act on?
   - **Owner**: which human accepts the result (e.g. `human:mike`)?
   - **Acceptance criteria**: distill checks that are mechanically checkable
     (a command passes, a file exists, a measurable threshold) — not vibes.
     Rewrite vague criteria into checkable ones and confirm them.
   - **Scope boundaries and priority**: what is explicitly out of bounds; how
     urgent relative to other work?

3. **Dispatch** once the user confirms the distilled fields:

   ```bash
   npm run maop -- intake "path/to/doc.md" \
     --title "Short title" \
     --outcome "What done means, in prose" \
     --owner human:name \
     --criterion "First observable check" \
     --criterion "Second observable check" \
     --scope "What is in and out of bounds" \
     --deliverable "The expected artifact" \
     --dispatch
   ```

   Pass every distilled acceptance criterion as its own `--criterion`: they
   are recorded with stable ids and are the ONLY criteria the verifier checks.
   Criteria the document already lists under "Acceptance criteria" or
   "Acceptance checks" are recorded automatically as PRD-1, PRD-2…, and its
   "Scope" and "Deliverables" sections fill `--scope` and `--deliverable`.
   `--dispatch` refuses a handoff with no criteria or no scope.
   Quote every value properly (shell double quotes; escape embedded quotes).
   The original document is copied into `.maop/docs/` and rides along in the
   task's context, so the planner reads the full doc, not just these fields.

4. **Report** the task id the command prints, and the dashboard link
   (`http://127.0.0.1:<port>` — port from `maop.config.json`, default 4100).
   Mention `npm run maop -- task show <id>` for watching progress.

## If the user is not ready to commit

Run the same command **without `--dispatch`** (flags for whatever fields exist
so far are fine). Without `--dispatch` the task always parks in the `intake`
state — durable, never dispatched, even when title, outcome, and owner are all
present — with any gaps recorded. It can be released later via this skill or
`maop task revise` (a revision that leaves the spec complete moves it out of
`intake`). Never pass `--dispatch` for a spec the user has not confirmed:
dispatch never sends an underspecified task to the planner.
