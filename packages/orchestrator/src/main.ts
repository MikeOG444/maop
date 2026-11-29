import { loadCatalog } from '@maop/catalog'
import { loadConfig, Store } from '@maop/core'
import { Orchestrator } from './orchestrator.ts'

const config = loadConfig()
const store = new Store(config.dbPath)
const catalog = loadCatalog(config.catalogDir)
const orchestrator = new Orchestrator({ config, store, catalog })
const handle = orchestrator.start()

console.log(
  `[maop] orchestrator listening on http://127.0.0.1:${config.port} · db ${config.dbPath} · ` +
    `${catalog.listRoles().length} role(s) from ${config.catalogDir}`
)

let shuttingDown = false
function shutdown(signal: string): void {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[maop] ${signal} received, shutting down`)
  // handle.stop() is async: it drains the worker pool (SIGTERM, bounded
  // grace, SIGKILL stragglers). Await it before closing the store and
  // exiting, so child-exit audit rows land and no write hits a closed store.
  handle
    .stop()
    .catch((err) => console.error('[maop] shutdown error:', err instanceof Error ? err.message : err))
    .finally(() => {
      store.close()
      process.exit(0)
    })
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
