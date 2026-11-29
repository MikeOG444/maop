import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { loadConfig, MaopConfigSchema } from '@maop/core'
import { scaffoldDefaultCatalog } from '@maop/catalog'
import { parseArgs } from '../args.ts'
import { bold, dim } from '../output.ts'

const HELP = `${bold('maop init')} — set up a MAOP project in the current directory

Usage: maop init [--force]

Writes maop.config.json with defaults (if absent, or always with --force),
creates the .maop/ state directory, and scaffolds the default role catalog
(planner, implementer, verifier + skill registry) when the catalog
directory is missing.

New configs enable the worker pool (pool.enabled: true, maxWorkers 2,
runner "claude"): the orchestrator starts with zero workers and brings
them online as released work requires. Set pool.runner to "mock" to try
the flow offline, or pool.enabled to false to run workers by hand.`

export async function cmdInit(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { force: 'boolean' }, 'init')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }

  const root = process.cwd()
  const rel = (p: string) => relative(root, p) || '.'
  const created: string[] = []

  const configPath = join(root, 'maop.config.json')
  if (!existsSync(configPath) || args.bool('force')) {
    // New projects get the managed worker pool on: release a PRD and MAOP
    // starts workers as demand requires (the schema fills in runner "claude",
    // maxWorkers 2). Existing configs are never rewritten without --force.
    const defaults = MaopConfigSchema.parse({ pool: { enabled: true } })
    writeFileSync(configPath, JSON.stringify(defaults, null, 2) + '\n')
    created.push('maop.config.json (defaults, worker pool enabled)')
  } else {
    console.log(dim('maop.config.json already exists (use --force to overwrite)'))
  }

  const config = loadConfig(root)

  const stateDir = dirname(config.dbPath)
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true })
    created.push(`${rel(stateDir)}/ (shared task record lives here)`)
  }

  if (!existsSync(config.catalogDir)) {
    scaffoldDefaultCatalog(config.catalogDir)
    created.push(`${rel(config.catalogDir)}/ (default roles + skill registry)`)
  }

  if (created.length > 0) {
    console.log(bold('Created:'))
    for (const c of created) console.log(`  ${c}`)
  } else {
    console.log('Nothing to create — project already initialized.')
  }

  console.log('')
  console.log(bold('Next steps:'))
  console.log(`  1. npm run maop orchestrator        ${dim(`# dashboard + API on http://127.0.0.1:${config.port}`)}`)
  console.log(`  2. npm run maop -- intake my-prd.md --outcome "What done means" --owner human:you --dispatch`)
  console.log(dim(`     Release a PRD — MAOP starts workers as needed (pool.enabled in maop.config.json);`))
  console.log(dim(`     set pool.runner to "mock" to try it offline. Drop --dispatch to park a draft in intake.`))
  console.log(dim(`  Or: npm run maop demo             # in-process end-to-end proof (mock runner)`))
  console.log(dim(`  Or: npm run maop -- demo --pool   # zero-workers proof: the pool starts and stops real workers`))
  return 0
}
