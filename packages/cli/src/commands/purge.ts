import { cleanupApply, cleanupPreview, type CleanupWorkspace, type PurgeResult, type Task, type TaskState } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { age, bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop purge')} — delete old terminal tasks and every record attached to them

Usage: maop purge [--older-than 30d] [--states done,canceled] [--project p] [--yes] [--workspaces] [--include-published] [--vacuum]

Options:
  --older-than D   Age cutoff on last update: <N>d, <N>h or <N>m (default 30d)
  --states a,b     Terminal states to purge (default done,canceled,superseded;
                   'failed' only when named explicitly)
  --yes            Actually delete. Without it this is a dry run that reports
                   what would go and changes nothing.
  --project p      Only this project's tasks
  --workspaces     Also remove reclaimable workspace directories (never one
                   holding the only copy of a commit; see 'maop cleanup --help')
  --include-published
                   Also delete PRDs whose verified result was published, merged or
                   pushed (default: kept; their maop/... branches stay in the repository)
  --vacuum         Run VACUUM afterwards to reclaim database file space

Tasks are skipped (with reasons) when a pending decision, a live child, a
surviving dependent, or a surviving result linking their delivery still needs
them. 'maop cleanup' is the fuller view (per project and age, sizes, workers).`

export function parseOlderThan(raw: string): number {
  const m = /^(\d+)([dhm])$/.exec(raw)
  if (!m) throw new CliError(`--older-than expects <N>d, <N>h or <N>m (e.g. 30d), got '${raw}'`)
  const unit = m[2] === 'd' ? 86_400_000 : m[2] === 'h' ? 3_600_000 : 60_000
  return Number(m[1]) * unit
}

/** Cutoff ISO timestamp for a window of `ms` before now; clean error when the math leaves the Date range. */
export function cutoffIso(ms: number, flag: string): string {
  const d = new Date(Date.now() - ms)
  if (Number.isNaN(d.getTime())) throw new CliError(`${flag} value is too large — the cutoff is before the beginning of time`)
  return d.toISOString()
}

export async function cmdPurge(argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    { 'older-than': 'string', states: 'string', project: 'string', yes: 'boolean', workspaces: 'boolean', 'include-published': 'boolean', vacuum: 'boolean' },
    'purge'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }

  const before = cutoffIso(parseOlderThan(args.str('older-than') ?? '30d'), '--older-than')
  const statesRaw = args.str('states')
  const states = statesRaw
    ? (statesRaw.split(',').map((s) => s.trim()).filter(Boolean) as TaskState[])
    : undefined
  const yes = args.bool('yes')
  const project = args.str('project')
  const withWorkspaces = args.bool('workspaces')
  const includePublished = args.bool('include-published')

  const { config, store } = openContext()
  try {
    const runPurge = (dryRun: boolean): PurgeResult => {
      try {
        return store.purge({ before, states, dryRun, project, includePublished })
      } catch (err) {
        // Invalid --states etc. must surface as a clean one-liner, not a stack.
        if (err instanceof Error && !(err instanceof CliError)) throw new CliError(err.message)
        throw err
      }
    }

    // Dry run first in every mode: task details must be read before deletion.
    const dry = runPurge(true)
    const details = new Map<string, Task>()
    for (const id of dry.taskIds) {
      const t = store.getTask(id)
      if (t) details.set(id, t)
    }
    // Workspaces go through the cleanup engine (its commit protections), and
    // are evaluated before the records go, while their tasks are still known.
    let workspaces: CleanupWorkspace[] = []
    let result: PurgeResult = dry
    const ctx = { store, workspacesDir: config.workspacesDir, dbPath: config.dbPath }
    try {
      if (withWorkspaces && yes) {
        const res = await cleanupApply(ctx, { before, states, project, workspaces: true, includePublished, sizes: false })
        result = res.purge ?? dry
        workspaces = res.preview.groups.flatMap((g) => g.workspaces)
      } else {
        if (withWorkspaces) workspaces = (await cleanupPreview(ctx, { before, states, project, records: false, workspaces: true, sizes: false })).groups.flatMap((g) => g.workspaces)
        if (yes) result = runPurge(false)
      }
    } catch (err) {
      if (err instanceof Error && !(err instanceof CliError)) throw new CliError(err.message)
      throw err
    }

    const verb = yes ? 'Purged' : 'Would purge'
    console.log(
      `${bold(verb)} tasks in states [${result.states.join(', ')}] last updated before ${result.cutoff}`
    )
    if (result.taskIds.length === 0) {
      console.log(dim('  nothing to purge'))
    } else {
      const rows = result.taskIds.map((id) => {
        const t = details.get(id)
        return [id, t?.state ?? '-', truncate(t?.title ?? '-', 44), t ? age(t.updatedAt) : '-']
      })
      console.log(table(['id', 'state', 'title', 'age'], rows))
    }

    if (result.skipped.length > 0) {
      console.log(`\n${bold('Skipped')}`)
      for (const s of result.skipped) console.log(`  ${s.id}  ${dim(s.reason)}`)
    }

    const countStr = Object.entries(result.counts)
      .map(([t, n]) => `${t}=${n}`)
      .join('  ')
    console.log(`\n${yes ? 'Rows deleted' : 'Rows that would be deleted'}: ${countStr}`)

    if (withWorkspaces) {
      const removed = workspaces.filter((w) => w.reclaimable)
      console.log(`${yes ? 'Removed' : 'Would remove'} ${removed.length} workspace director${removed.length === 1 ? 'y' : 'ies'}`)
      for (const w of removed) console.log(dim(`  ${w.path}`))
      for (const w of workspaces.filter((x) => !x.reclaimable)) console.log(dim(`  kept ${w.path}: ${w.reason}`))
    }

    if (args.bool('vacuum')) {
      if (yes) {
        store.db.exec('VACUUM')
        console.log('VACUUM complete')
      } else {
        console.log(dim('VACUUM would run after deletion'))
      }
    }

    if (!yes) console.log(`\n${dim('Dry run — nothing was deleted.')} Run again with ${bold('--yes')} to delete.`)
    return 0
  } finally {
    store.close()
  }
}
