import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { RoleConfigSchema, type PinnedRole } from '@maop/core'
import { loadSkillRegistry, type SkillRegistryEntry } from './skills.ts'

/**
 * Keys that role.yaml accepts in snake_case. Everything else in the schema is
 * single-word, so this map is the whole normalization surface.
 */
const SNAKE_KEYS: Record<string, string> = {
  max_turns: 'maxTurns',
  hands_off: 'handsOff',
  verify_role: 'verifyRole',
  timeout_minutes: 'timeoutMinutes',
  max_budget_usd: 'maxBudgetUsd',
  permission_mode: 'permissionMode',
}

function normalizeKeys(raw: unknown): unknown {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    out[SNAKE_KEYS[key] ?? key] = value
  }
  return out
}

/**
 * Load one role directory (role.yaml + instructions.md) into a PinnedRole.
 * The version is the sha256 of the raw bytes of both files, so any edit to
 * either produces a new version (guiding principle 5: the record says exactly
 * which configuration acted).
 */
export function loadRole(dir: string): PinnedRole {
  const yamlPath = join(dir, 'role.yaml')
  const instructionsPath = join(dir, 'instructions.md')
  if (!existsSync(yamlPath)) {
    throw new Error(`role directory ${dir} has no role.yaml`)
  }
  const yamlBytes = readFileSync(yamlPath)
  const instructionBytes = existsSync(instructionsPath) ? readFileSync(instructionsPath) : Buffer.alloc(0)

  let parsed: unknown
  try {
    parsed = parseYaml(yamlBytes.toString('utf8'))
  } catch (err) {
    throw new Error(`invalid YAML in ${yamlPath}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const result = RoleConfigSchema.safeParse(normalizeKeys(parsed))
  if (!result.success) {
    throw new Error(`invalid role config in ${yamlPath}: ${result.error.message}`)
  }
  const config = { ...result.data, instructions: instructionBytes.toString('utf8') }

  const version = createHash('sha256').update(yamlBytes).update(instructionBytes).digest('hex')
  return { config, version, dir }
}

/** The role catalog: every valid role directory under <catalogDir>/roles. */
export class Catalog {
  readonly catalogDir: string
  roles: Map<string, PinnedRole>

  constructor(catalogDir: string) {
    this.catalogDir = catalogDir
    this.roles = new Map()
    this.reload()
  }

  getRole(name: string): PinnedRole | undefined {
    return this.roles.get(name)
  }

  listRoles(): PinnedRole[] {
    return [...this.roles.values()].sort((a, b) => a.config.name.localeCompare(b.config.name))
  }

  /** Re-scan the roles directory from disk. */
  reload(): void {
    this.roles = new Map()
    const rolesDir = join(this.catalogDir, 'roles')
    if (!existsSync(rolesDir)) return
    for (const entry of readdirSync(rolesDir).sort()) {
      const dir = join(rolesDir, entry)
      if (!statSync(dir).isDirectory()) continue
      if (!existsSync(join(dir, 'role.yaml'))) continue
      const role = loadRole(dir)
      // The directory name is the catalog identity; a mismatching `name:`
      // field would let two names refer to one config, so reject it.
      if (role.config.name !== entry) {
        throw new Error(
          `role directory ${dir} is named "${entry}" but role.yaml declares name "${role.config.name}"`
        )
      }
      this.roles.set(role.config.name, role)
    }
  }

  /** The skill registry that ships alongside the roles. */
  skills(): SkillRegistryEntry[] {
    return loadSkillRegistry(this.catalogDir)
  }
}

/** Load the catalog at `catalogDir`. A missing directory yields an empty catalog. */
export function loadCatalog(catalogDir: string): Catalog {
  return new Catalog(catalogDir)
}
