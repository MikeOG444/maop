import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditCatalog, loadSkillRegistry, resolveSkillPin, vendorSkill } from '@maop/catalog'
import { CliError, parseArgs } from '../args.ts'
import { openCatalog, openContext } from '../context.ts'
import { bold, dim, table, truncate } from '../output.ts'

const HELP = `${bold('maop catalog')} — the skill registry behind the roles

Usage:
  maop catalog list              Skills with trust level, roles, and pin status
  maop catalog audit             Flag unpinned or otherwise risky catalog entries (exit 1 if any)
  maop catalog pin [skillName]   Resolve pins (commit SHAs) for one or all unpinned skills
                                 and write them back into catalog/skills/registry.json
  maop catalog vendor [skillName]  Fetch pinned skills into catalog/skills/vendor/

Skills are referenced by pinned source so every run is reproducible;
discover new ones from curated catalogs (VoltAgent/awesome-agent-skills,
awesomeskill.ai) and add them to the registry.`

// Structural view of a registry entry; kept loose so the CLI only depends on
// the fields it actually touches.
interface RegistryEntry {
  name?: string
  source?: string
  pin?: string | null
  trust?: string
  roles?: string[]
  why?: string
}

export async function cmdCatalog(argv: string[]): Promise<number> {
  const sub = argv[0]
  const rest = argv.slice(1)
  switch (sub) {
    case 'list':
      return catalogList(rest)
    case 'audit':
      return catalogAudit(rest)
    case 'pin':
      return catalogPin(rest)
    case 'vendor':
      return catalogVendor(rest)
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP)
      return sub === undefined ? 1 : 0
    default:
      throw new CliError(`unknown subcommand 'catalog ${sub}' (try 'maop catalog --help')`)
  }
}

async function catalogList(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'catalog list')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { config, store } = openContext()
  try {
    const catalog = openCatalog(config)
    const skills = catalog.skills()
    if (skills.length === 0) {
      console.log('skill registry is empty')
      return 0
    }
    const rows = skills.map((s) => [
      s.name,
      s.trust ?? 'community',
      (s.roles ?? []).join(',') || '-',
      s.pin ? s.pin.slice(0, 10) : dim('unpinned'),
      truncate(s.why ?? '', 40),
    ])
    console.log(table(['skill', 'trust', 'roles', 'pin', 'why'], rows))
    return 0
  } finally {
    store.close()
  }
}

async function catalogAudit(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'catalog audit')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { config, store } = openContext()
  try {
    openCatalog(config) // validates the directory exists
    const issues = auditCatalog(config.catalogDir)
    if (issues.length === 0) {
      console.log('catalog audit: no issues')
      return 0
    }
    console.log(`catalog audit: ${issues.length} issue${issues.length === 1 ? '' : 's'}`)
    for (const issue of issues) console.log(`  - ${issue}`)
    return 1
  } finally {
    store.close()
  }
}

async function catalogPin(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'catalog pin')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const only = args.positionals[0]
  const { config, store } = openContext()
  try {
    openCatalog(config)
    const registryPath = join(config.catalogDir, 'skills', 'registry.json')
    if (!existsSync(registryPath)) throw new CliError(`no skill registry at ${registryPath}`)

    let doc: unknown
    try {
      doc = JSON.parse(readFileSync(registryPath, 'utf8'))
    } catch (err) {
      throw new CliError(`invalid JSON in ${registryPath}: ${err instanceof Error ? err.message : String(err)}`)
    }
    // The registry may be a bare array or wrap the entries; mutate in place so
    // the rewrite preserves the document's shape.
    const entries: RegistryEntry[] | undefined = Array.isArray(doc)
      ? (doc as RegistryEntry[])
      : doc && typeof doc === 'object' && Array.isArray((doc as { skills?: unknown }).skills)
        ? ((doc as { skills: RegistryEntry[] }).skills)
        : doc && typeof doc === 'object' && Array.isArray((doc as { entries?: unknown }).entries)
          ? ((doc as { entries: RegistryEntry[] }).entries)
          : undefined
    if (!entries) throw new CliError(`${registryPath} does not contain a skill entry array`)

    const targets = only ? entries.filter((e) => e.name === only) : entries.filter((e) => !e.pin)
    if (only && targets.length === 0) {
      throw new CliError(`no skill named '${only}' in the registry (skills: ${entries.map((e) => e.name).join(', ')})`)
    }
    if (targets.length === 0) {
      console.log('all skills are already pinned')
      return 0
    }

    let pinned = 0
    let failed = 0
    for (const entry of targets) {
      const label = entry.name ?? '(unnamed)'
      if (!entry.source) {
        console.log(`  ${label}: no source recorded, cannot pin`)
        failed += 1
        continue
      }
      const sha = await resolveSkillPin(entry.source)
      if (sha) {
        entry.pin = sha
        console.log(`  ${label}: pinned to ${sha.slice(0, 12)}`)
        pinned += 1
      } else {
        console.log(`  ${label}: could not resolve a pin for ${entry.source}`)
        failed += 1
      }
    }

    if (pinned > 0) {
      writeFileSync(registryPath, JSON.stringify(doc, null, 2) + '\n')
      console.log(`wrote ${registryPath} (${pinned} pin${pinned === 1 ? '' : 's'} updated)`)
    }
    if (failed > 0) {
      process.stderr.write(`maop: ${failed} skill${failed === 1 ? '' : 's'} could not be pinned\n`)
      return 1
    }
    return 0
  } finally {
    store.close()
  }
}

async function catalogVendor(argv: string[]): Promise<number> {
  const args = parseArgs(argv, {}, 'catalog vendor')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const only = args.positionals[0]
  const { config, store } = openContext()
  try {
    openCatalog(config)
    const registry = loadSkillRegistry(config.catalogDir)
    const targets = only ? registry.filter((e) => e.name === only) : registry
    if (only && targets.length === 0) {
      throw new CliError(`no skill named '${only}' in the registry (skills: ${registry.map((e) => e.name).join(', ')})`)
    }
    if (targets.length === 0) {
      console.log('skill registry is empty — nothing to vendor')
      return 0
    }
    let failed = 0
    for (const entry of targets) {
      if (!entry.pin) {
        console.log(`  ${entry.name}: unpinned — run 'npm run maop catalog pin ${entry.name}' first`)
        failed += 1
        continue
      }
      try {
        const dest = await vendorSkill(entry, config.catalogDir)
        console.log(`  ${entry.name}: vendored ${entry.pin.slice(0, 12)} → ${dest}`)
      } catch (err) {
        console.log(`  ${entry.name}: vendor failed — ${err instanceof Error ? err.message : String(err)}`)
        failed += 1
      }
    }
    if (failed > 0) {
      process.stderr.write(`maop: ${failed} skill${failed === 1 ? '' : 's'} could not be vendored\n`)
      return 1
    }
    return 0
  } finally {
    store.close()
  }
}
