import { draftReleaseTarget, IntakeError, releaseDraft } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext } from '../context.ts'
import { bold, dim } from '../output.ts'
import { printTarget } from './intake.ts'

const HELP = `${bold('maop task release')} — release a parked draft PRD for planning

Usage: maop task release <id> [--dry-run] [--by name] [--json]

Shows where the work will land (project, repository, base branch, base
commit) and pins that base on the task: agents branch from the committed HEAD
as it is now; uncommitted changes are not visible to them. Refused while the
handoff has gaps, or when the project is archived or its repository is missing.`

export async function taskRelease(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { 'dry-run': 'boolean', by: 'string', json: 'boolean' }, 'task release')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const id = args.positionals[0]
  if (!id) throw new CliError('usage: maop task release <id> [--dry-run]')
  const { store } = openContext()
  try {
    if (!store.getTask(id)) throw new CliError(`no task ${id}`)
    const pre = await draftReleaseTarget(store, id)
    if (args.bool('json') && (args.bool('dry-run') || pre.problems.length)) {
      console.log(JSON.stringify({ target: pre.target, gaps: pre.gaps, problems: pre.problems }, null, 2))
      return pre.problems.length ? 1 : 0
    }
    if (!args.bool('json')) printTarget(pre.target)
    if (pre.problems.length) {
      throw new CliError(['release refused:', ...pre.problems.map((p) => `  ${p.message}${p.hint ? `\n    ${p.hint}` : ''}`)].join('\n'))
    }
    if (args.bool('dry-run')) {
      console.log(dim('  --dry-run: nothing was changed'))
      return 0
    }
    try {
      const { task, target } = await releaseDraft(store, id, asActor(args.str('by')))
      if (args.bool('json')) console.log(JSON.stringify({ task, target }, null, 2))
      else console.log(`released ${bold(task.id)} (${task.state})${target.base ? ` from ${target.base.branch ?? 'detached HEAD'}@${target.base.short}` : ''}`)
      return 0
    } catch (err) {
      if (err instanceof IntakeError) throw new CliError(`release refused: ${err.message}`)
      throw err
    }
  } finally {
    store.close()
  }
}
