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
directory is missing.`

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
    const defaults = MaopConfigSchema.parse({})
    writeFileSync(configPath, JSON.stringify(defaults, null, 2) + '\n')
    created.push('maop.config.json (defaults)')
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
  console.log(`  1. npm run maop -- task create --title "First task" --outcome "What done means" --owner human:you --role implementer`)
  console.log(`  2. npm run maop orchestrator        ${dim(`# dashboard + API on http://127.0.0.1:${config.port}`)}`)
  console.log(`  3. npm run maop -- worker --roles planner,implementer,verifier`)
  console.log(dim(`     (the worker's roles must cover the task's role; planner handles tasks created without one)`))
  console.log(dim(`  Or: npm run maop demo             # self-contained end-to-end proof (mock runner)`))
  return 0
}
