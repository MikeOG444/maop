import { parseArgs } from 'node:util'
import { loadCatalog } from '@maop/catalog'
import { loadConfig, Store } from '@maop/core'
import { createRunner, RUNNER_KINDS, type RunnerKind } from './runners/index.ts'
import { Worker } from './worker.ts'

function fail(message: string): never {
  console.error(`maop-worker: ${message}`)
  console.error(
    'usage: maop-worker --roles a,b [--runner mock|claude|herder] [--id w-1] [--project p | --projects a,b | --projects @active] [--poll ms] [--idle-exit ms]'
  )
  process.exit(1)
}

/** Shared validation for the millisecond flags (--poll, --idle-exit). */
function parsePositiveIntFlag(flag: string, raw: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    fail(`--${flag} expects a positive integer number of milliseconds (got "${raw}")`)
  }
  return n
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      roles: { type: 'string' },
      runner: { type: 'string' },
      id: { type: 'string' },
      project: { type: 'string' },
      projects: { type: 'string' },
      poll: { type: 'string' },
      'idle-exit': { type: 'string' },
    },
    allowPositionals: false,
  })

  const pollMs = values.poll != null ? parsePositiveIntFlag('poll', values.poll) : undefined
  const idleExitMs =
    values['idle-exit'] != null ? parsePositiveIntFlag('idle-exit', values['idle-exit']) : undefined

  const roles = (values.roles ?? '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)
  if (roles.length === 0) fail('--roles is required (comma-separated role names)')

  let runnerKind: RunnerKind
  if (values.runner != null) {
    if (!(RUNNER_KINDS as readonly string[]).includes(values.runner)) {
      fail(`unknown runner "${values.runner}" (expected ${RUNNER_KINDS.join('|')})`)
    }
    runnerKind = values.runner as RunnerKind
    // never silently fall back from an explicitly requested runner
    if (!(await createRunner(runnerKind).available())) {
      fail(
        `runner "${runnerKind}" is not available` +
          (runnerKind === 'claude'
            ? ' (needs the Agent SDK plus ANTHROPIC_API_KEY or a `claude` binary on PATH)'
            : runnerKind === 'herder'
              ? ' (needs `herder` on PATH with `herder doctor` passing — see docs/herder.md)'
              : '')
      )
    }
  } else if (await createRunner('claude').available()) {
    runnerKind = 'claude'
  } else {
    // Never silently fall back to the mock runner: it FABRICATES delivered and
    // verified outcomes (every criterion "passes" with evidence "mock"), so an
    // implicit fallback would let a misconfigured worker close real tasks with
    // fake work. Mock must be an explicit choice.
    fail(
      'no runner available: the claude runner needs the Agent SDK plus ANTHROPIC_API_KEY or a `claude` ' +
        'binary on PATH. The mock runner fabricates delivered/verified outcomes and is never used ' +
        'implicitly — pass --runner mock explicitly if that is really what you want (demos/tests only).'
    )
  }

  let config = loadConfig(process.cwd())
  if (values.project) config = { ...config, project: values.project }
  // --projects a,b: serve several projects (the pool passes every active one)
  // --projects @active: follow the registry (every active project, re-read each poll)
  const followActiveProjects = values.projects?.trim() === '@active'
  const projects = followActiveProjects ? [] : (values.projects ?? '').split(',').map((p) => p.trim()).filter(Boolean)
  if (values.project && projects.length) fail('use --project or --projects, not both')
  if (pollMs != null) config = { ...config, pollMs }

  const store = new Store(config.dbPath)
  const catalog = await loadCatalog(config.catalogDir)

  const worker = new Worker({ config, store, catalog, roles, runner: runnerKind, id: values.id, idleExitMs, projects: projects.length ? projects : undefined, followActiveProjects })
  console.log(
    `[maop] worker ${worker.id} starting — roles=${roles.join(',')} runner=${runnerKind} project${projects.length > 1 || followActiveProjects ? 's' : ''}=${followActiveProjects ? '@active' : projects.length ? projects.join(',') : config.project} db=${config.dbPath}` +
      (idleExitMs != null ? ` idle-exit=${idleExitMs}ms` : '')
  )
  await worker.run()
  store.close()
}

main().catch((err) => {
  console.error('maop-worker: fatal:', err)
  process.exit(1)
})
