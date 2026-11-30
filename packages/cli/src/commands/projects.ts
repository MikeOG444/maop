import {
  describeProject,
  describeProjects,
  displayPath,
  previewProjectSetup,
  previewRelink,
  projectsFolder,
  ProjectOpError,
  ProjectSetupError,
  relinkProject,
  setDefaultProject,
  setProjectsFolder,
  setupProject,
  SETTING,
  type ProjectView,
  type RelinkPreview,
  type SetupContext,
  type SetupInput,
  type SetupPreview,
  type SetupProblem,
} from '@maop/core'
import { CliError, parseArgs } from '../args.ts'
import { asActor, openContext, type CliContext } from '../context.ts'
import { bold, dim, field, table } from '../output.ts'

const HELP = `${bold('maop projects')} — the repositories MAOP works in

A project is a Git repository (or, for older history, a name without one).
Released PRDs land in a project: agents branch from its committed HEAD, and
the verified result comes back as a branch there. Opening a repository never
moves, copies or changes it; clone and new only ever write into a folder
that does not exist yet or is empty.

Usage:
  maop projects [list] [--all] [--json]         Active projects (--all: archived too)
  maop projects show <id> [--json]
  maop projects open <path> [--name N]          Register an existing repository, in place
  maop projects clone <url> [dest] [--name N]   Clone into dest, or <Projects folder>/<repo>
  maop projects new <name> [--path dest]        git init + an initial commit, in dest or <Projects folder>/<name>
  maop projects folder [<path> | --clear]       Show or set the Projects folder
  maop projects default [<id> | --clear]        Show or set the default project (intake, dashboard)
  maop projects rename <id> <name>
  maop projects relink <id> <path>              Attach or replace a project's repository (same checks as open)
  maop projects archive <id>                    Leave the active view; the pool stops serving it; history kept
  maop projects unarchive <id>

Every change prints its preview first (resolved path, what will happen,
warnings). --dry-run stops there. Problems print with a hint and exit 1.
--json prints machine-readable output. --by names the acting human.`

const FLAGS = { all: 'boolean', json: 'boolean', name: 'string', path: 'string', 'dry-run': 'boolean', clear: 'boolean', by: 'string' } as const

function setupCtx(ctx: CliContext): SetupContext {
  return { registry: ctx.store.projects, workspacesDir: ctx.config.workspacesDir, maopRoot: ctx.config.root, cwd: process.cwd() }
}

function withContext<T>(fn: (ctx: CliContext) => Promise<T>): Promise<T> {
  const ctx = openContext()
  // the configured project always exists, even before it has a task
  ctx.store.projects.registerLegacy(ctx.config.project)
  return fn(ctx).finally(() => ctx.store.close())
}

const FOLDER_HINT = `set one with ${bold('maop projects folder ~/Projects')} (any folder; it is created on first use), or pass a destination`

function repoCell(v: ProjectView): string {
  if (!v.path) return dim('no repository — inline deliverables')
  return v.displayPath
}

function headCell(v: ProjectView): string {
  if (!v.repo || v.health === 'missing' || v.health === 'not-a-repo') return '-'
  if (!v.repo.hasCommits) return 'no commits'
  return `${v.repo.branch ?? '(detached)'}@${v.repo.short}`
}

function statusCell(v: ProjectView): string {
  const bits: string[] = [v.status]
  if (v.health === 'missing') bits.push('REPOSITORY NOT FOUND')
  else if (v.health === 'not-a-repo') bits.push('NOT A REPOSITORY')
  else if (v.health === 'no-commits') bits.push('no commits')
  return bits.join(', ')
}

function printProblems(problems: SetupProblem[]): void {
  for (const p of problems) {
    process.stderr.write(`  problem: ${p.message}\n`)
    if (p.hint) process.stderr.write(`           ${dim(p.hint)}\n`)
  }
}

function printPreview(p: { path: string | null; actions: string[]; warnings: string[]; problems: SetupProblem[] }, extra: [string, string][] = []): void {
  console.log(`${bold('Preview')}`)
  for (const [k, v] of extra) console.log(field(k, v))
  console.log(field('Path', p.path ? displayPath(p.path) : '-'))
  if (p.actions.length) {
    console.log(`  ${dim('Will:')}`)
    for (const a of p.actions) console.log(`    - ${a}`)
  }
  for (const w of p.warnings) console.log(`  warning: ${w}`)
}

// ---------------------------------------------------------------------------

async function list(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects list')
  return withContext(async ({ store, config }) => {
    const views = await describeProjects(store.projects, { includeArchived: args.bool('all') })
    const folder = projectsFolder(store.projects)
    const defaultId = store.projects.getSetting(SETTING.DEFAULT_PROJECT)
    if (args.bool('json')) {
      console.log(JSON.stringify({ projectsFolder: folder, defaultProject: defaultId, projects: views }, null, 2))
      return 0
    }
    console.log(
      table(
        ['', 'id', 'name', 'repository', 'branch@head', 'dirty', 'unfinished', 'status'],
        views.map((v) => [
          v.isDefault ? '*' : '',
          v.id,
          v.name,
          repoCell(v),
          headCell(v),
          v.repo && v.repo.dirtyCount > 0 ? String(v.repo.dirtyCount) : '-',
          String(v.unfinished),
          statusCell(v),
        ])
      )
    )
    console.log('')
    console.log(field('Folder', folder ? displayPath(folder) : `not set — ${FOLDER_HINT}`))
    console.log(field('Default', defaultId ? `${defaultId} ${dim('(marked *)')}` : dim(`none set — intake uses the configured project "${config.project}"`)))
    for (const v of views) if (v.healthMessage && (v.health === 'missing' || v.health === 'not-a-repo')) console.log(`  warning: ${v.id}: ${v.healthMessage}`)
    if (!views.some((v) => v.path)) {
      console.log('')
      console.log(`  No project has a repository yet. Add one:`)
      console.log(dim(`    maop projects open ~/code/my-repo          # an existing repository, in place`))
      console.log(dim(`    maop projects clone https://host/acme/x.git # into the Projects folder`))
      console.log(dim(`    maop projects new my-idea                   # a fresh repository`))
    }
    return 0
  })
}

async function show(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects show')
  const id = args.positionals[0]
  if (!id) throw new CliError('usage: maop projects show <id>')
  return withContext(async ({ store }) => {
    const p = store.projects.get(id)
    if (!p) throw unknownProject(store.projects.list({ includeArchived: true }).map((x) => x.id), id)
    const v = await describeProject(store.projects, p)
    if (args.bool('json')) {
      console.log(JSON.stringify(v, null, 2))
      return 0
    }
    console.log(`${bold(v.name)} ${dim(`(${v.id})`)}${v.isDefault ? ' — default' : ''}`)
    console.log(field('Status', statusCell(v)))
    console.log(field('Repository', repoCell(v)))
    if (v.repo) {
      console.log(field('Branch@head', headCell(v)))
      console.log(field('Uncommitted', v.repo.dirtyCount ? `${v.repo.dirtyCount} change(s) — not visible to agents` : 'none'))
      if (v.repo.remotes.length) console.log(field('Remotes', v.repo.remotes.map((r) => `${r.name} ${r.url}`).join(', ')))
    }
    console.log(field('Source', v.source))
    console.log(field('Unfinished', String(v.unfinished)))
    if (v.retentionDays != null) console.log(field('Retention', `${v.retentionDays} days`))
    if (v.healthMessage) console.log(`  warning: ${v.healthMessage}`)
    return 0
  })
}

function unknownProject(known: string[], id: string): CliError {
  return new CliError(`unknown project "${id}"${known.length ? ` — known projects: ${known.join(', ')}` : ''} (see 'maop projects')`)
}

/** open / clone / new: preview, then (unless --dry-run) set up through the shared rules. */
async function setup(mode: SetupInput['mode'], input: SetupInput, args: ReturnType<typeof parseArgs>): Promise<number> {
  return withContext(async (ctx) => {
    const sctx = setupCtx(ctx)
    const preview = await previewProjectSetup(sctx, input)
    if (args.bool('json') && (args.bool('dry-run') || !preview.ok)) {
      console.log(JSON.stringify({ preview }, null, 2))
      return preview.ok ? 0 : 1
    }
    if (!args.bool('json')) printSetupPreview(preview)
    if (!preview.ok) {
      printProblems(preview.problems)
      if (preview.suggestion) process.stderr.write(`  try:     maop projects ${mode === 'create' ? 'new' : mode} ${mode === 'clone' ? `${input.url} ` : mode === 'create' ? `${input.name ?? ''} --path ` : ''}${displayPath(preview.suggestion.path)}\n`)
      if (preview.problems.some((p) => p.code === 'no-projects-folder')) process.stderr.write(`  first run: ${FOLDER_HINT}\n`)
      return 1
    }
    if (args.bool('dry-run')) {
      console.log(dim('  --dry-run: nothing was changed'))
      return 0
    }
    if (mode === 'clone' && !args.bool('json')) console.log(dim(`  cloning ${input.url} … (this can take a while for a large repository)`))
    try {
      const { project, created } = await setupProject(sctx, input, asActor(args.str('by')))
      if (args.bool('json')) {
        console.log(JSON.stringify({ project: await describeProject(ctx.store.projects, project), created }, null, 2))
        return 0
      }
      console.log(created ? `registered project ${bold(project.id)} at ${displayPath(project.path)}` : `already registered as ${bold(project.id)}; nothing changed`)
      console.log(dim(`  release a PRD into it: maop intake prd.md --project ${project.id} --dispatch`))
      return 0
    } catch (err) {
      if (err instanceof ProjectSetupError) {
        if (args.bool('json')) console.log(JSON.stringify({ preview: err.preview }, null, 2))
        else printProblems(err.preview.problems)
        return 1
      }
      throw err
    }
  })
}

function printSetupPreview(p: SetupPreview): void {
  const extra: [string, string][] = p.existing ? [['Project', `${p.existing.name} (${p.existing.id}) — already registered`]] : [['Project', p.name === p.id ? p.id : `${p.name} (id ${p.id})`]]
  if (p.pathSource === 'projects-folder') extra.push(['From', 'the Projects folder'])
  printPreview(p, extra)
  if (p.repo?.isRepo && p.repo.head) console.log(field('Base', `${p.repo.branch ?? '(detached)'}@${p.repo.head.slice(0, 7)}`))
}

async function folder(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects folder')
  const target = args.positionals[0]
  return withContext(async ({ store }) => {
    if (!target && !args.bool('clear')) {
      const f = projectsFolder(store.projects)
      if (args.bool('json')) console.log(JSON.stringify({ projectsFolder: f }))
      else console.log(f ? displayPath(f) : `not set — ${FOLDER_HINT}`)
      return 0
    }
    try {
      const res = setProjectsFolder(store.projects, args.bool('clear') ? null : target!, asActor(args.str('by')), process.cwd())
      if (args.bool('json')) console.log(JSON.stringify({ projectsFolder: res.path, warnings: res.warnings }))
      else {
        console.log(res.path ? `Projects folder: ${displayPath(res.path)}` : 'Projects folder cleared')
        for (const w of res.warnings) console.log(`  note: ${w}`)
      }
      return 0
    } catch (err) {
      if (err instanceof ProjectOpError) throw new CliError(err.message)
      throw err
    }
  })
}

async function defaultCmd(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects default')
  const id = args.positionals[0]
  return withContext(async ({ store, config }) => {
    if (!id && !args.bool('clear')) {
      const d = store.projects.getSetting(SETTING.DEFAULT_PROJECT)
      if (args.bool('json')) console.log(JSON.stringify({ defaultProject: d, fallback: config.project }))
      else console.log(d ?? `none set — intake uses the configured project "${config.project}"`)
      return 0
    }
    try {
      setDefaultProject(store.projects, args.bool('clear') ? null : id!, asActor(args.str('by')))
    } catch (err) {
      if (err instanceof ProjectOpError) throw new CliError(err.message)
      throw err
    }
    if (args.bool('json')) console.log(JSON.stringify({ defaultProject: args.bool('clear') ? null : id }))
    else console.log(args.bool('clear') ? 'default project cleared' : `default project: ${bold(id!)}`)
    return 0
  })
}

async function rename(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects rename')
  const [id, ...nameParts] = args.positionals
  const name = nameParts.join(' ').trim()
  if (!id || !name) throw new CliError('usage: maop projects rename <id> <name>')
  return withContext(async ({ store }) => {
    const cur = store.projects.get(id)
    if (!cur) throw unknownProject(store.projects.list({ includeArchived: true }).map((x) => x.id), id)
    if (!args.bool('json')) {
      console.log(bold('Preview'))
      console.log(`    - Rename "${cur.name}" to "${name}" (the id ${id} and all history stay the same)`)
    }
    if (args.bool('dry-run')) return 0
    const p = store.projects.update(id, { name }, asActor(args.str('by')))
    console.log(args.bool('json') ? JSON.stringify(p) : `renamed ${id} to "${p.name}"`)
    return 0
  })
}

async function relink(argv: string[]): Promise<number> {
  const args = parseArgs(argv, FLAGS, 'projects relink')
  const [id, path] = args.positionals
  if (!id || !path) throw new CliError('usage: maop projects relink <id> <path>')
  return withContext(async (ctx) => {
    if (!ctx.store.projects.get(id)) throw unknownProject(ctx.store.projects.list({ includeArchived: true }).map((x) => x.id), id)
    const sctx = setupCtx(ctx)
    const preview: RelinkPreview = await previewRelink(sctx, id, path)
    if (args.bool('json') && (args.bool('dry-run') || !preview.ok)) {
      console.log(JSON.stringify({ preview }, null, 2))
      return preview.ok ? 0 : 1
    }
    if (!args.bool('json')) printPreview(preview, [['Project', id]])
    if (!preview.ok) {
      printProblems(preview.problems)
      return 1
    }
    if (args.bool('dry-run')) {
      console.log(dim('  --dry-run: nothing was changed'))
      return 0
    }
    try {
      const { project } = await relinkProject(sctx, id, path, asActor(args.str('by')))
      console.log(args.bool('json') ? JSON.stringify(project) : `project ${bold(id)} now points at ${displayPath(project.path)}`)
      return 0
    } catch (err) {
      if (err instanceof ProjectOpError) {
        printProblems(err.problems)
        return 1
      }
      throw err
    }
  })
}

async function archive(argv: string[], on: boolean): Promise<number> {
  const verb = on ? 'archive' : 'unarchive'
  const args = parseArgs(argv, FLAGS, `projects ${verb}`)
  const id = args.positionals[0]
  if (!id) throw new CliError(`usage: maop projects ${verb} <id>`)
  return withContext(async ({ store }) => {
    const cur = store.projects.get(id)
    if (!cur) throw unknownProject(store.projects.list({ includeArchived: true }).map((x) => x.id), id)
    const unfinished = store.projects.activeTaskCount(id)
    // a refusal is the preview's answer, as in setup previews: no "will do" lines first
    if (on && unfinished > 0) {
      throw new CliError(`cannot archive "${id}": it has ${unfinished} unfinished task(s) — finish or cancel them first (maop task list --project ${id})`)
    }
    if (!args.bool('json')) {
      console.log(bold('Preview'))
      if (on) {
        console.log(`    - Archive "${cur.name}": it leaves the active view and the pool stops serving it.`)
        console.log(`      Every record stays; unarchive brings it back.`)
      } else console.log(`    - Unarchive "${cur.name}": it returns to the active view and the pool serves it again.`)
    }
    if (args.bool('dry-run')) return 0
    const p = on ? store.projects.archive(id, asActor(args.str('by'))) : store.projects.unarchive(id, asActor(args.str('by')))
    if (on && store.projects.getSetting(SETTING.DEFAULT_PROJECT) === id) store.projects.setSetting(SETTING.DEFAULT_PROJECT, null, asActor(args.str('by')))
    console.log(args.bool('json') ? JSON.stringify(p) : `${id} is ${p.status}`)
    return 0
  })
}

export async function cmdProjects(argv: string[]): Promise<number> {
  const sub = argv[0]
  const rest = argv.slice(1)
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(HELP)
    return 0
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(HELP)
    return 0
  }
  switch (sub) {
    case undefined:
    case 'list':
      return list(sub === undefined ? argv : rest)
    case 'show':
      return show(rest)
    case 'open': {
      const args = parseArgs(rest, FLAGS, 'projects open')
      if (!args.positionals[0]) throw new CliError('usage: maop projects open <path> [--name N]')
      return setup('open', { mode: 'open', path: args.positionals[0], name: args.str('name') }, args)
    }
    case 'clone': {
      const args = parseArgs(rest, FLAGS, 'projects clone')
      if (!args.positionals[0]) throw new CliError('usage: maop projects clone <url> [dest] [--name N]')
      return setup('clone', { mode: 'clone', url: args.positionals[0], path: args.positionals[1] ?? args.str('path'), name: args.str('name') }, args)
    }
    case 'new': {
      const args = parseArgs(rest, FLAGS, 'projects new')
      const name = args.positionals.join(' ').trim() || args.str('name')
      if (!name && !args.str('path')) throw new CliError('usage: maop projects new <name> [--path dest]')
      return setup('create', { mode: 'create', name, path: args.str('path') }, args)
    }
    case 'folder':
      return folder(rest)
    case 'default':
      return defaultCmd(rest)
    case 'rename':
      return rename(rest)
    case 'relink':
      return relink(rest)
    case 'archive':
      return archive(rest, true)
    case 'unarchive':
      return archive(rest, false)
    default:
      // `maop projects --all` / `--json` are list flags
      if (sub.startsWith('--')) return list(argv)
      throw new CliError(`unknown subcommand 'projects ${sub}' (try 'maop projects --help')`)
  }
}
