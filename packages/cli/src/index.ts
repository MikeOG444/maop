import { CliError } from './args.ts'
import { ROOT_HELP } from './help.ts'
import { cmdInit } from './commands/init.ts'
import { cmdTask } from './commands/task.ts'
import { cmdIntake } from './commands/intake.ts'
import { cmdPurge } from './commands/purge.ts'
import { cmdCleanup } from './commands/cleanup.ts'
import { cmdReport } from './commands/report.ts'
import { cmdMetrics } from './commands/metrics.ts'
import { cmdDecide, cmdDecisions } from './commands/decisions.ts'
import { cmdWorkers } from './commands/workers.ts'
import { cmdRoles } from './commands/roles.ts'
import { cmdCatalog } from './commands/catalog.ts'
import { cmdOrchestrator } from './commands/orchestrator.ts'
import { cmdWorker } from './commands/worker.ts'
import { cmdEvents } from './commands/events.ts'
import { cmdDemo } from './commands/demo.ts'
import { cmdProjects } from './commands/projects.ts'
import { cmdResult } from './commands/result.ts'

export { CliError } from './args.ts'

/**
 * Run the maop CLI. Returns the process exit code. Expected failures (bad
 * flags, missing ids, refused operations) surface as a one-line message on
 * stderr with exit code 1 — never a stack trace.
 */
export async function runCli(argv: string[]): Promise<number> {
  const command = argv[0]
  const rest = argv.slice(1)
  try {
    switch (command) {
      case undefined:
        console.log(ROOT_HELP)
        return 1
      case 'help':
      case '--help':
      case '-h':
        console.log(ROOT_HELP)
        return 0
      case 'init':
        return await cmdInit(rest)
      case 'task':
        return await cmdTask(rest)
      case 'projects':
        return await cmdProjects(rest)
      case 'intake':
        return await cmdIntake(rest)
      case 'purge':
        return await cmdPurge(rest)
      case 'cleanup':
        return await cmdCleanup(rest)
      case 'report':
        return await cmdReport(rest)
      case 'metrics':
        return await cmdMetrics(rest)
      case 'decisions':
        return await cmdDecisions(rest)
      case 'decide':
        return await cmdDecide(rest)
      case 'workers':
        return await cmdWorkers(rest)
      case 'roles':
        return await cmdRoles(rest)
      case 'catalog':
        return await cmdCatalog(rest)
      case 'orchestrator':
        return await cmdOrchestrator(rest)
      case 'worker':
        return await cmdWorker(rest)
      case 'events':
        return await cmdEvents(rest)
      case 'demo':
        return await cmdDemo(rest)
      case 'result':
        return await cmdResult(rest)
      default:
        process.stderr.write(`maop: unknown command '${command}'\n\n`)
        console.log(ROOT_HELP)
        return 1
    }
  } catch (err) {
    if (err instanceof CliError) {
      process.stderr.write(`maop: ${err.message}\n`)
      return err.exitCode
    }
    throw err
  }
}
