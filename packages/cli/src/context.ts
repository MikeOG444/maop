import { existsSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { loadConfig, Store, type MaopConfig } from '@maop/core'
import { loadCatalog } from '@maop/catalog'
import { CliError } from './args.ts'

export type Catalog = ReturnType<typeof loadCatalog>

export interface CliContext {
  config: MaopConfig
  store: Store
}

/**
 * Open config + shared record for the current directory. Unless
 * `requireProject` is false, refuse when there is neither a config file nor a
 * database — opening the store would silently create one in the wrong place.
 */
export function openContext(opts: { requireProject?: boolean } = {}): CliContext {
  const root = process.cwd()
  const config = loadConfig(root)
  const hasConfig = existsSync(join(root, 'maop.config.json'))
  if ((opts.requireProject ?? true) && !hasConfig && !existsSync(config.dbPath)) {
    throw new CliError(`no MAOP project in ${root} (no maop.config.json or .maop/maop.db) — run 'npm run maop init' first`)
  }
  const store = new Store(config.dbPath)
  // the configured project always exists (as in the API, pool and intake), so
  // every command sees the same registry the dashboard does
  store.projects.registerLegacy(config.project)
  return { config, store }
}

export function openCatalog(config: MaopConfig): Catalog {
  if (!existsSync(config.catalogDir)) {
    throw new CliError(`catalog directory not found at ${config.catalogDir} — run 'npm run maop init' to scaffold it`)
  }
  return loadCatalog(config.catalogDir)
}

export function defaultActor(): string {
  try {
    return `human:${userInfo().username}`
  } catch {
    return 'human:local'
  }
}

/** Normalize a --by value to an actor string; bare names become "human:<name>". */
export function asActor(name: string | undefined): string {
  if (!name) return defaultActor()
  return name.includes(':') ? name : `human:${name}`
}

export function readJsonFile(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new CliError(`cannot read file: ${path}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (err) {
    throw new CliError(`invalid JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Turn a zod validation error into a readable CliError; rethrow anything else. */
export function rethrowValidation(err: unknown, what: string): never {
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues: unknown }).issues)) {
    const issues = (err as { issues: { path?: (string | number)[]; message?: string }[] }).issues
    const lines = issues
      .slice(0, 8)
      .map((iss) => `  ${(iss.path ?? []).join('.') || '(root)'}: ${iss.message ?? 'invalid'}`)
    throw new CliError(`invalid ${what}:\n${lines.join('\n')}`)
  }
  throw err
}
