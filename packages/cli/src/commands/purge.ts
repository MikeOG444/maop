import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { PurgeResult, Task, TaskState } from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { age, bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop purge')} — delete old terminal tasks and every record attached to them

Usage: maop purge [--older-than 30d] [--states done,canceled] [--yes] [--workspaces] [--vacuum]

Options:
  --older-than D   Age cutoff on last update: <N>d, <N>h or <N>m (default 30d)
  --states a,b     Terminal states to purge (default done,canceled,superseded;
                   'failed' only when named explicitly)
  --yes            Actually delete. Without it this is a dry run that reports
                   what would go and changes nothing.
  --workspaces     Also remove each purged task's workspace directory
  --vacuum         Run VACUUM afterwards to reclaim database file space

Tasks are skipped (with reasons) when a pending decision, a live child, or a
surviving dependent still needs them.`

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
    { 'older-than': 'string', states: 'string', yes: 'boolean', workspaces: 'boolean', vacuum: 'boolean' },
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

  const { config, store } = openContext()
  try {
    const runPurge = (dryRun: boolean): PurgeResult => {
      try {
        return store.purge({ before, states, dryRun })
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
    const result = yes ? runPurge(false) : dry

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

    if (args.bool('workspaces')) {
      const removed: string[] = []
      for (const id of result.taskIds) {
        const dir = join(config.workspacesDir, id)
        if (!existsSync(dir)) continue
        if (yes) rmSync(dir, { recursive: true, force: true })
        removed.push(dir)
      }
      console.log(`${yes ? 'Removed' : 'Would remove'} ${removed.length} workspace director${removed.length === 1 ? 'y' : 'ies'}`)
      for (const d of removed) console.log(dim(`  ${d}`))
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
