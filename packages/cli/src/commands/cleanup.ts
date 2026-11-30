import {
  cleanupApply,
  cleanupPreview,
  CleanupInputError,
  formatBytes,
  parseAge,
  retentionView,
  setRetention,
  storageSizes,
  type CleanupApplyResult,
  type CleanupContext,
  type CleanupInput,
  type CleanupPreview,
  type TaskState,
} from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext } from '../context.ts'
import { age, bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop cleanup')} — preview, then apply, removal of finished records, stale workers and workspaces

Usage:
  maop cleanup [--project p] [--older-than 30d] [--states done,canceled] [--workers] [--workspaces] [--include-published] [--yes] [--vacuum] [--json]
  maop cleanup retention [--days N | --off] [--project p] [--include-published | --keep-published]
  maop cleanup sizes [--json]

Without --yes this is a preview: it shows, per project and age, what would be
deleted, what is kept and why, and changes nothing. --yes recomputes the same
preview and applies it.

Options:
  --project p      Only this project's records and workspaces (and workers registered for it)
  --older-than D   Age cutoff on last update: <N>d, <N>h or <N>m (default 30d)
  --states a,b     Terminal states (default done,canceled,superseded; 'failed' only when named)
  --no-records     Leave task records alone (workers / workspaces only)
  --workers        Also remove offline worker entries with no active claim, last seen
                   before --worker-age (default: the same age as --older-than)
  --worker-age D   Age for stale workers
  --workspaces     Also remove reclaimable workspace directories
  --include-published
                   Also forget PRDs whose verified result was published, merged or
                   pushed (default: kept). Their maop/... branches stay in the repository.
  --yes            Apply
  --vacuum         Run VACUUM afterwards to give the database file space back
  --json           Machine-readable output
  --by name        Who is applying (default: you)

Never removed: active work; records with a pending decision, active claim or
unresolved external action; records a surviving task still needs (child,
dependency, supersession, a delivery its result links); published results
(unless --include-published); a workspace holding the only copy of a commit
(every ref, HEAD, reflog and delivery commit must be reachable in the project
repository or its MAOP hub — apply first saves the rest into the hub under
refs/maop/rescue/..., or keeps the workspace when there is no hub); a
workspace with uncommitted changes; a non-empty folder that is not a MAOP
workspace; _-prefixed directories (the hub); a project's own checkout.

Retention: 'maop cleanup retention --days 90' sets the global default;
'--project p --days 30' overrides it for one project (the project value wins);
'--off' clears it. '--include-published' / '--keep-published' sets whether
retention also forgets published results (default: kept). The orchestrator
applies retention at start and hourly, only where days are set.`

function ageFlag(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined
  try {
    return parseAge(raw)
  } catch {
    throw new CliError(`${flag} expects <N>d, <N>h or <N>m (e.g. 30d), got '${raw}'`)
  }
}

function wrap<T>(fn: () => Promise<T>): Promise<T> {
  return fn().catch((err) => {
    if (err instanceof CleanupInputError) throw new CliError(err.message)
    throw err
  })
}

export function printPreview(p: CleanupPreview, applied?: CleanupApplyResult): void {
  const verb = applied ? 'Cleaned up' : 'Cleanup preview'
  const scope = p.project ? `project ${p.project}` : 'all projects'
  console.log(`${bold(verb)} — ${scope}; tasks in [${p.states.join(', ')}] last updated before ${p.cutoff}`)
  if (p.groups.length === 0) console.log(dim('  nothing in scope'))
  for (const g of p.groups) {
    const label = g.project ? `${g.name} (${g.project})${g.status === 'archived' ? ' — archived' : ''}` : g.name
    console.log(`\n${bold(label)}${g.project ? dim(`  ${g.activeTasks} active task(s) kept`) : ''}`)
    const rows = g.buckets
      .filter((b) => b.tasks || b.workspaces)
      .map((b) => [b.label, String(b.tasks), String(b.workspaces), formatBytes(b.workspaceBytes)])
    if (rows.length) console.log(table(['age', 'tasks', 'workspaces', 'space'], rows))
    if (g.tasks.length) {
      console.log(applied ? '  Deleted records:' : '  Would delete records:')
      for (const t of g.tasks) console.log(`    ${t.id}  ${t.state.padEnd(10)} ${truncate(t.title, 44)}  ${dim(age(t.updatedAt))}`)
    }
    if (g.publishedForgotten?.length) {
      console.log(applied ? '  Forgot published results:' : '  Published results that will be forgotten:')
      for (const r of g.publishedForgotten) console.log(`    ${r.id}  ${truncate(r.title, 36)}  ${r.branch ? `branch ${r.branch}` : dim('(branch unknown)')}`)
      console.log(dim('    Their branches stay in the repository; MAOP will no longer know about them.'))
    }
    if (g.skipped.length) {
      console.log('  Kept records:')
      for (const s of g.skipped) console.log(`    ${s.id}  ${truncate(s.title, 36)}  ${dim(s.reason)}`)
    }
    const reclaim = g.workspaces.filter((w) => w.reclaimable)
    const kept = g.workspaces.filter((w) => !w.reclaimable)
    if (reclaim.length) {
      console.log(applied ? '  Removed workspaces:' : '  Would remove workspaces:')
      for (const w of reclaim) console.log(`    ${w.path}  ${dim(formatBytes(w.bytes))}${w.rescue?.length ? dim(` — first saves ${w.rescue.length} commit(s) into the project hub`) : ''}`)
    }
    if (kept.length) {
      console.log('  Kept workspaces:')
      for (const w of kept) console.log(`    ${w.path}  ${dim(w.reason ?? '')}`)
    }
  }
  if (p.include.workers) {
    console.log(`\n${bold('Stale workers')} ${dim(`(offline, last seen before ${p.workerCutoff})`)}`)
    if (!p.workers.length) console.log(dim('  none'))
    for (const w of p.workers) console.log(`  ${w.id}  ${dim(age(w.heartbeatAt))}  ${w.removable ? (applied ? 'removed' : 'would remove') : dim(`kept: ${w.reason}`)}`)
  }
  if (p.include.records) {
    const counts = Object.entries(p.counts).map(([t, n]) => `${t}=${n}`).join('  ')
    console.log(`\n${applied ? 'Rows deleted' : 'Rows that would be deleted'}: ${counts}`)
  }
  if (p.storage) {
    const s = p.storage
    console.log(
      `Storage: database ${formatBytes(s.database.bytes)} + WAL ${formatBytes(s.database.walBytes)}; ` +
        `workspaces ${formatBytes(s.workspaces.totalBytes)}${s.workspaces.hubBytes ? `; hubs ${formatBytes(s.workspaces.hubBytes)}` : ''}`
    )
  }
  if (applied) {
    if (applied.keptAtApply.length) for (const k of applied.keptAtApply) console.log(dim(`kept at apply: ${k.path} — ${k.reason}`))
    for (const r of applied.rescued ?? []) console.log(dim(`saved commits of ${r.path} into the hub: ${r.refs.join(', ')}`))
    console.log(`Freed ${formatBytes(applied.freedBytes)} of workspace space${applied.vacuumed ? '; VACUUM complete' : ''}`)
  } else {
    console.log(`\n${dim('Preview — nothing was deleted.')} Run again with ${bold('--yes')} to apply.`)
  }
}

async function cmdRetention(argv: string[]): Promise<number> {
  const args = parseArgs(
    argv,
    { days: 'number', off: 'boolean', project: 'string', 'include-published': 'boolean', 'keep-published': 'boolean', json: 'boolean', by: 'string' },
    'cleanup retention'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { store } = openContext()
  try {
    const project = args.str('project')
    if (args.has('days') && args.bool('off')) throw new CliError('use either --days N or --off, not both')
    if (args.bool('include-published') && args.bool('keep-published')) throw new CliError('use either --include-published or --keep-published, not both')
    const includePublished = args.bool('include-published') ? true : args.bool('keep-published') ? false : undefined
    if (args.has('days') || args.bool('off') || includePublished !== undefined) {
      const days = args.bool('off') ? null : args.has('days') ? (args.num('days') as number) : undefined
      try {
        setRetention(store, { days, project, includePublished }, asActor(args.str('by')))
      } catch (err) {
        if (err instanceof CleanupInputError) throw new CliError(err.message)
        throw err
      }
    } else if (project && !store.projects.get(project)) {
      throw new CliError(`unknown project "${project}"`)
    }
    const view = retentionView(store)
    if (args.bool('json')) {
      console.log(JSON.stringify(view, null, 2))
      return 0
    }
    console.log(
      `${bold('Retention')} — global default: ${view.globalDays === null ? 'off (records are kept until you clean up)' : `${view.globalDays} days`}`
    )
    console.log(`  published results: ${view.includePublished ? 'forgotten too (their branches stay in the repository)' : 'kept'}`)
    const rows = view.projects
      .filter((p) => !project || p.id === project)
      .map((p) => [
        p.id,
        p.status,
        p.retentionDays === null ? dim('default') : `${p.retentionDays}d`,
        p.effectiveDays === null ? 'off' : `${p.effectiveDays}d`,
        p.purgedBefore ?? '-',
      ])
    console.log(table(['project', 'status', 'override', 'applies', 'purged before'], rows))
    console.log(dim('The orchestrator applies retention at start and hourly, only where days apply. A project override wins over the default.'))
    return 0
  } finally {
    store.close()
  }
}

async function cmdSizes(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { json: 'boolean' }, 'cleanup sizes')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { config, store } = openContext()
  try {
    const s = await storageSizes({ store, workspacesDir: config.workspacesDir, dbPath: config.dbPath })
    if (args.bool('json')) {
      console.log(JSON.stringify(s, null, 2))
      return 0
    }
    console.log(`${bold('Database')}  ${s.database.path}`)
    console.log(`  file ${formatBytes(s.database.bytes)}, WAL ${formatBytes(s.database.walBytes)}, total ${formatBytes(s.database.totalBytes)}`)
    console.log(`${bold('Workspaces')}  ${s.workspaces.dir}`)
    console.log(`  total ${formatBytes(s.workspaces.totalBytes)}${s.workspaces.hubBytes ? `, hubs ${formatBytes(s.workspaces.hubBytes)}` : ''}`)
    if (s.workspaces.byProject.length) {
      console.log(
        table(
          ['project', 'workspaces', 'space'],
          s.workspaces.byProject.map((r) => [r.project ?? dim('(unattributed)'), String(r.count), formatBytes(r.bytes)])
        )
      )
    }
    return 0
  } finally {
    store.close()
  }
}

export async function cmdCleanup(argv: string[]): Promise<number> {
  if (argv[0] === 'retention') return cmdRetention(argv.slice(1))
  if (argv[0] === 'sizes') return cmdSizes(argv.slice(1))
  const args = parseArgs(
    argv,
    {
      project: 'string',
      'older-than': 'string',
      states: 'string',
      'no-records': 'boolean',
      workers: 'boolean',
      'worker-age': 'string',
      workspaces: 'boolean',
      'include-published': 'boolean',
      yes: 'boolean',
      vacuum: 'boolean',
      json: 'boolean',
      by: 'string',
    },
    'cleanup'
  )
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  if (args.positionals.length) throw new CliError(`unknown cleanup subcommand '${args.positionals[0]}' (try 'maop cleanup --help')`)
  const input: CleanupInput = {
    project: args.str('project'),
    olderThanMs: ageFlag(args.str('older-than') ?? '30d', '--older-than'),
    states: args.str('states') ? (args.str('states')!.split(',').map((s) => s.trim()).filter(Boolean) as TaskState[]) : undefined,
    records: !args.bool('no-records'),
    workers: args.bool('workers'),
    staleWorkerAgeMs: ageFlag(args.str('worker-age'), '--worker-age'),
    workspaces: args.bool('workspaces'),
    includePublished: args.bool('include-published'),
    vacuum: args.bool('vacuum'),
  }
  const { config, store } = openContext()
  const ctx: CleanupContext = { store, workspacesDir: config.workspacesDir, dbPath: config.dbPath }
  try {
    if (args.bool('yes')) {
      const res = await wrap(() => cleanupApply(ctx, input, asActor(args.str('by'))))
      if (args.bool('json')) console.log(JSON.stringify(res, null, 2))
      else printPreview(res.preview, res)
    } else {
      const preview = await wrap(() => cleanupPreview(ctx, input))
      if (args.bool('json')) console.log(JSON.stringify(preview, null, 2))
      else printPreview(preview)
    }
    return 0
  } finally {
    store.close()
  }
}
