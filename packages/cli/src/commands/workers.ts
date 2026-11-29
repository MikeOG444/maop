import { unreportedPinnedRoles, VERSION_UNREPORTED, workerClaimant } from '@maop/core'
import { parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { age, bold, table, truncate } from '../output.ts'

const HELP = `${bold('maop workers')} — worker registry and heartbeats

Usage: maop workers

A worker is marked offline by the orchestrator when its heartbeat goes
stale; its active claims simply expire and are requeued.`

export async function cmdWorkers(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'workers')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { store } = openContext()
  try {
    const workers = store.listWorkers()
    if (workers.length === 0) {
      console.log(`no workers registered — start one with 'npm run maop -- worker --roles planner,implementer,verifier'`)
      return 0
    }
    const pins = new Map(store.listRolePins().map((p) => [p.name, p.version]))
    const rows = workers.map((w) => [
      w.id,
      truncate(w.name, 20),
      w.status,
      w.roles.join(','),
      w.runner,
      `${age(w.heartbeatAt)} ago`,
      (() => {
        const roles = unreportedPinnedRoles(workerClaimant(w), pins)
        return roles.length ? `${VERSION_UNREPORTED} (pinned: ${roles.join(',')})` : ''
      })(),
    ])
    console.log(table(['id', 'name', 'status', 'roles', 'runner', 'heartbeat', 'note'], rows))
    return 0
  } finally {
    store.close()
  }
}
