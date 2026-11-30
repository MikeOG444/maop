import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { describeGaps, extractH1, intakeDocument, IntakeError, type IntakeInput, type ReleaseTarget } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext, rethrowValidation } from '../context.ts'
import { bold, dim, field } from '../output.ts'

const HELP = `${bold('maop intake')} — bring a document (PRD, spec, notes) into MAOP as a task

Usage: maop intake <file> [options]

Options:
  --title T       Task title (default: first '# ' heading in the file, else the filename)
  --outcome O     What done means, in prose
  --owner X       Accountable owner, e.g. human:mike (bare names get human:)
  --criterion C   An observable acceptance criterion (repeatable). Added to the
                  criteria found in the document's "Acceptance criteria" or
                  "Acceptance checks" section, which are recorded as PRD-1, PRD-2…
  --scope S       What is in and out of bounds (default: the "Scope" section)
  --deliverable D The expected deliverable (default: the "Deliverables" or
                  "What to produce" section)
  --project p     Project id from 'maop projects' (default: the default project,
                  else config.project). Unknown ids are refused
  --priority n    Higher runs first (default 0)
  --dispatch      Queue for planning now; without it the task parks in intake.
                  Refused unless the handoff is complete (title, outcome, owner,
                  acceptance criteria, scope): dispatch never sends an
                  underspecified task. Release pins the base: the project
                  repository's current branch and committed HEAD
                  (uncommitted changes are not visible to agents). A project
                  that is archived or whose repository is missing is refused

The document does not need to be ready. Without --dispatch the task always
parks in 'intake' — a durable state the orchestrator never dispatches — even
when the spec is complete, until you release it (in chat via the maop-intake
skill, 'maop task release <id>', or Release in the dashboard).
The file is copied into the state directory as the durable record and referenced
in the task's context; the original is untouched. See docs/intake.md.`

// The parsing and release rules live in @maop/core (intake.ts), shared with the dashboard.
export { extractH1, extractHandoff } from '@maop/core'

/** The two refinement paths, shown whenever a spec is not ready to dispatch. */
function refinementGuidance(taskId: string | undefined): string[] {
  const lines = [
    `  Two ways to finish the spec:`,
    `  1. Chat-first (best for raw docs): open this repo in Claude Code — the ${bold('maop-intake')}`,
    `     skill reads the doc, interviews you briefly, and dispatches when ready. See docs/intake.md.`,
  ]
  if (taskId) {
    lines.push(
      `  2. Direct: put the missing fields in a JSON patch and revise the task:`,
      dim(`       echo '{"outcome": "what done means", "owner": "human:you"}' > patch.json`),
      dim(`       maop task revise ${taskId} --file patch.json --reason "completed spec"`)
    )
  } else {
    lines.push(
      `  2. Direct: re-run with the missing flags (--outcome "..." --owner human:you),`,
      `     or drop --dispatch to park the task in 'intake' and finish it later.`
    )
  }
  return lines
}

/** The release target block: where released work will land. Printed before every intake. */
export function printTarget(target: ReleaseTarget, log: (s: string) => void = console.log): void {
  const p = target.project
  log(`  ${bold('Target')}`)
  if (!p) {
    for (const pr of target.problems) log(`    ${pr.message}${pr.hint ? dim(` — ${pr.hint}`) : ''}`)
    return
  }
  log(field('Project', `${p.name === p.id ? p.id : `${p.name} (${p.id})`}${p.status === 'archived' ? ' [archived]' : ''}`))
  if (target.mode === 'inline') log(field('Repository', 'none — inline deliverables'))
  else log(field('Repository', p.displayPath))
  if (target.base) {
    log(field('Base branch', target.base.branch ?? '(detached HEAD)'))
    log(field('Base commit', target.base.short))
  }
  if (target.notice) log(`    ${dim(target.notice)}`)
  for (const w of target.warnings) log(`    warning: ${w}`)
  for (const pr of target.problems) log(`    problem: ${pr.message}${pr.hint ? dim(` — ${pr.hint}`) : ''}`)
}

export async function cmdIntake(argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    {
      title: 'string',
      outcome: 'string',
      owner: 'string',
      criterion: 'list',
      scope: 'string',
      deliverable: 'string',
      project: 'string',
      priority: 'number',
      dispatch: 'boolean',
    },
    'intake'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const file = args.positionals[0]
  if (!file) throw new CliError(`usage: maop intake <file> [--title T] [--outcome O] [--owner X] [--project p] [--dispatch]`)

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new CliError(`cannot read file: ${file}`)
  }
  if (text.trim() === '') throw new CliError(`${file} is empty — nothing to intake`)
  const ownerFlag = args.str('owner')
  const input: IntakeInput = {
    text,
    bytes: readFileSync(file),
    fileName: basename(file),
    // --title, else the document's first '# ' heading, else the file name
    title: args.str('title') ?? (extractH1(text) ? undefined : basename(file)),
    outcome: args.str('outcome') ?? '',
    owner: ownerFlag ? asActor(ownerFlag) : '',
    criteria: args.list('criterion'),
    scope: args.str('scope'),
    deliverable: args.str('deliverable'),
    project: args.str('project'),
    priority: args.int('priority'),
    dispatch: args.bool('dispatch'),
  }

  const { config, store } = openContext()
  try {
    let result
    try {
      result = await intakeDocument(store, config, input, asActor(ownerFlag))
    } catch (err) {
      if (err instanceof IntakeError) {
        const lines: string[] = []
        if (err.gaps.length) {
          lines.push(`--dispatch refused: ${describeGaps(err.gaps)} — dispatch never sends an underspecified task to the planner.`)
        }
        const other = err.problems.filter((p) => p.code !== 'gaps' || !err.gaps.length)
        if (other.length) {
          lines.push(`${input.dispatch ? 'release' : 'intake'} refused: ${other.map((p) => p.message).join('; ')}`)
          for (const p of other) if (p.hint) lines.push(`  ${p.hint}`)
        }
        if (err.target?.project) {
          lines.push('')
          printTarget(err.target, (l) => lines.push(l))
        }
        if (err.gaps.length) lines.push('', ...refinementGuidance(undefined))
        throw new CliError(lines.join('\n'))
      }
      rethrowValidation(err, 'task spec')
    }
    const { task, docRef, draft, target } = result
    const missing = draft.gaps.map((g) => g.field)

    console.log(`created ${bold(task.id)} (${task.state})`)
    console.log(dim(`  ${docRef} (recorded in the task's context, pinned to this exact content)`))
    printTarget(target)

    if (task.state === 'intake') {
      console.log('')
      if (missing.length > 0) {
        console.log(`  missing: ${bold(missing.join(', '))} — parked in ${bold('intake')} (durable, never dispatched)`)
        console.log('')
        console.log(`  To release it, finish the spec — a complete revised spec leaves intake.`)
        console.log('')
        for (const line of refinementGuidance(task.id)) console.log(line)
      } else {
        console.log(`  parked in ${bold('intake')} as a draft (durable, never dispatched, no base pinned) — the spec is complete`)
        console.log('')
        console.log(`  To release it (the base is pinned at release time):`)
        console.log(dim(`       maop task release ${task.id}`))
        console.log(dim(`       or Release on the PRDs tab of the dashboard`))
      }
    } else {
      console.log(`  queued for planning — the planner decomposes it into child tasks`)
      console.log(`  watch:     maop task show ${task.id}`)
      if (config.port !== 0) console.log(`  dashboard: http://127.0.0.1:${config.port}`)
    }
    return 0
  } finally {
    store.close()
  }
}
