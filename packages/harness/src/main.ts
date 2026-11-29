import { parseArgs } from 'node:util'
import { loadCatalog } from '@maop/catalog'
import { loadConfig, Store } from '@maop/core'
import { createRunner, RUNNER_KINDS, type RunnerKind } from './runners/index.ts'
import { Worker } from './worker.ts'

function fail(message: string): never {
  console.error(`maop-worker: ${message}`)
  console.error('usage: maop-worker --roles a,b [--runner mock|claude|herder] [--id w-1] [--project p]')
  process.exit(1)
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      roles: { type: 'string' },
      runner: { type: 'string' },
      id: { type: 'string' },
      project: { type: 'string' },
    },
    allowPositionals: false,
  })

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

  const store = new Store(config.dbPath)
  const catalog = await loadCatalog(config.catalogDir)

  const worker = new Worker({ config, store, catalog, roles, runner: runnerKind, id: values.id })
  console.log(
    `[maop] worker ${worker.id} starting — roles=${roles.join(',')} runner=${runnerKind} project=${config.project} db=${config.dbPath}`
  )
  await worker.run()
  store.close()
}

main().catch((err) => {
  console.error('maop-worker: fatal:', err)
  process.exit(1)
})
