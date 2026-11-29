import { CliError, parseArgs } from '../args.ts'
import { asActor, openCatalog, openContext } from '../context.ts'
import { bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop roles')} — role catalog with pinned versions

Usage:
  maop roles                       List roles (version = content hash of the role dir)
  maop roles pin <name> [--by name]  Approve the current version for dispatch

An assignment always records role@version, so the shared record says
exactly which configuration acted. Pinning writes the approval into the
shared record (role_pins).`

export async function cmdRoles(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { by: 'string' }, 'roles')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const ctx = openContext()
  const { config, store } = ctx
  try {
    const catalog = openCatalog(config)
    const roles = catalog.listRoles()

    if (args.positionals[0] === 'pin') {
      const name = args.positionals[1]
      if (!name) throw new CliError(`usage: maop roles pin <name>`)
      const role = roles.find((r) => r.config.name === name)
      if (!role) {
        throw new CliError(`no role '${name}' in the catalog (roles: ${roles.map((r) => r.config.name).join(', ')})`)
      }
      const by = asActor(args.str('by'))
      store.pinRole(name, role.version, by)
      console.log(`pinned ${bold(name)}@${role.version.slice(0, 8)} ${dim(`approved by ${by}`)}`)
      return 0
    }
    if (args.positionals.length > 0) {
      throw new CliError(`unknown subcommand 'roles ${args.positionals[0]}' (try 'maop roles --help')`)
    }

    if (roles.length === 0) {
      console.log(`catalog at ${config.catalogDir} has no roles — run 'npm run maop init' to scaffold defaults`)
      return 0
    }
    const rows = roles.map((r) => {
      const pin = store.getRolePin(r.config.name)
      const pinned = !pin ? 'no' : pin.version === r.version ? 'yes' : `stale (${pin.version.slice(0, 8)})`
      return [
        r.config.name,
        truncate(r.config.description, 42),
        r.config.model ?? '-',
        r.version.slice(0, 8),
        pinned,
      ]
    })
    console.log(table(['role', 'description', 'model', 'version', 'pinned'], rows))
    return 0
  } finally {
    store.close()
  }
}
