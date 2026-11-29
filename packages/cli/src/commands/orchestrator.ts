import { Orchestrator } from '@maop/orchestrator'
import { parseArgs } from '../args.ts'
import { openCatalog, openContext } from '../context.ts'
import { bold, dim, waitForShutdown } from '../output.ts'

const HELP = `${bold('maop orchestrator')} — dispatcher, watcher loops, HTTP API, dashboard

Usage: maop orchestrator

Runs until interrupted (ctrl-c). Serves the control dashboard and the
JSON API on the configured port (maop.config.json, default 4100),
bound to 127.0.0.1.`

export async function cmdOrchestrator(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'orchestrator')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { config, store } = openContext()
  const catalog = openCatalog(config)
  const orchestrator = new Orchestrator({ config, store, catalog })
  const handle = orchestrator.start()
  await handle.ready // a bind failure (busy port) prints its own one-liner and exits
  console.log(`${bold('maop orchestrator')} running`)
  console.log(`  dashboard + API  http://127.0.0.1:${config.port}`)
  console.log(`  shared record    ${config.dbPath}`)
  console.log(dim('  ctrl-c to stop'))
  const signal = await waitForShutdown()
  console.log(dim(`received ${signal}, shutting down…`))
  await handle.stop() // drains the worker pool before the store closes
  store.close()
  console.log('orchestrator stopped')
  return 0
}
