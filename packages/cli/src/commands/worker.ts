import { Worker } from '@maop/harness'
import { CliError, parseArgs } from '../args.ts'
import { openCatalog, openContext } from '../context.ts'
import { bold, dim } from '../output.ts'

const HELP = `${bold('maop worker')} — a pull-based worker harness

Usage: maop worker --roles a,b [--runner mock|claude|herder] [--id w1] [--name n]

The worker polls the shared record, claims eligible steps for its roles,
runs them with the selected runner, and reports structured outcomes.
Runs until interrupted (ctrl-c); its lease simply expires if it dies.

Runners:
  mock     deterministic outcomes from the task's scope.mock (tests, demo)
  claude   Claude Code headless in an isolated per-task workspace
  herder   sessions supervised via herder (https://herder.sh)`

const RUNNERS = ['mock', 'claude', 'herder'] as const
type Runner = (typeof RUNNERS)[number]

export async function cmdWorker(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { roles: 'string', runner: 'string', id: 'string', name: 'string' }, 'worker')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const roles = args
    .require('roles')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)
  if (roles.length === 0) throw new CliError(`--roles needs at least one role name`)
  const runner = (args.str('runner') ?? 'mock') as Runner
  if (!(RUNNERS as readonly string[]).includes(runner)) {
    throw new CliError(`unknown runner '${runner}' (runners: ${RUNNERS.join(', ')})`)
  }

  const { config, store } = openContext()
  const catalog = openCatalog(config)
  const worker = new Worker({
    config,
    store,
    catalog,
    roles,
    runner,
    id: args.str('id'),
    name: args.str('name'),
  })

  const stop = (): void => {
    console.log(dim('\nshutting down…'))
    worker.stop()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  console.log(`${bold('maop worker')} running roles [${roles.join(', ')}] with the ${runner} runner`)
  console.log(dim(`  shared record ${config.dbPath} — ctrl-c to stop`))
  await worker.run()
  store.close()
  console.log('worker stopped')
  return 0
}
