import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { RoleConfig } from '@maop/core'
import { loadCatalog } from './roles.ts'

const execFileAsync = promisify(execFile)

// ---------------------------------------------------------------------------
// Validation
//
// Registry entries may be hand-edited or copied from third-party catalogs, so
// every field that reaches a filesystem path or a git invocation is validated
// twice: once at registry load (zod refinements below) and again at each use
// site (vendorSkill / resolveSkillPin / installSkillsIntoWorkspace), so a
// value that bypasses the schema still cannot inject git options or escape
// the directories this module is allowed to touch.
// ---------------------------------------------------------------------------

/** Skill names become path segments; single segment, no leading dash or dot. */
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Pinned commits are full lowercase sha1 hex, nothing git could parse as an option. */
const SKILL_PIN_RE = /^[0-9a-f]{40}$/

const SCP_LIKE_SOURCE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/

export interface SkillGitOptions {
  /**
   * Permit file:// sources. Only for tests that vendor from a local fixture
   * repo; real registries must use https://, ssh://, or git@host:path.
   */
  allowFileUrls?: boolean
}

/** Returns an error message, or null when `name` is a safe path segment. */
function skillNameError(name: string): string | null {
  if (!SKILL_NAME_RE.test(name)) {
    return `invalid skill name '${name}': must match ${SKILL_NAME_RE} (single path segment, no slashes, no leading '-' or '.')`
  }
  return null
}

/** Returns an error message, or null when `source` is a fetchable git URL. */
function skillSourceError(source: string, allowFileUrls = false): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f]/.test(source)) {
    return `invalid skill source '${source}': whitespace and control characters are not allowed`
  }
  if (source.startsWith('-')) {
    return `invalid skill source '${source}': may not start with '-'`
  }
  if (/^https:\/\/./.test(source)) return null
  if (/^ssh:\/\/./.test(source)) return null
  if (SCP_LIKE_SOURCE_RE.test(source)) return null
  if (allowFileUrls && /^file:\/\/./.test(source)) return null
  return `invalid skill source '${source}': must be https://..., ssh://..., or git@host:path (transport helpers like ext:: and local paths are not allowed)`
}

/** Returns an error message, or null when `pin` is a full lowercase commit sha. */
function skillPinError(pin: string): string | null {
  if (!SKILL_PIN_RE.test(pin)) {
    return `invalid skill pin '${pin}': must be a 40-character lowercase hex commit sha`
  }
  return null
}

/** Returns an error message, or null when `path` is a safe relative subtree path. */
function skillPathError(path: string): string | null {
  if (path === '') return null
  if (path.includes('\\')) {
    return `invalid skill path '${path}': backslashes are not allowed`
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    return `invalid skill path '${path}': absolute paths are not allowed`
  }
  if (path.split('/').some((seg) => seg === '..')) {
    return `invalid skill path '${path}': '..' segments are not allowed`
  }
  return null
}

function assertValid(error: string | null): void {
  if (error) throw new Error(error)
}

/** Assert `child` resolves to a path strictly inside `base`. */
function assertContained(base: string, child: string, what: string): string {
  const resolvedBase = resolve(base)
  const resolvedChild = resolve(child)
  if (resolvedChild === resolvedBase || !resolvedChild.startsWith(resolvedBase + sep)) {
    throw new Error(`${what} '${child}' escapes '${base}'`)
  }
  return resolvedChild
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const SkillRegistryEntrySchema = z.object({
  name: z
    .string()
    .min(1)
    .superRefine((name, ctx) => {
      const err = skillNameError(name)
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
    }),
  /** Git repo URL the skill lives in (https://, ssh://, or git@host:path). */
  source: z
    .string()
    .min(1)
    .superRefine((source, ctx) => {
      const err = skillSourceError(source)
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
    }),
  /** Directory of the skill inside the repo; '' means the repo root. */
  path: z
    .string()
    .default('')
    .superRefine((path, ctx) => {
      const err = skillPathError(path)
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
    }),
  /** Pinned commit SHA; null until `maop catalog pin` resolves one. */
  pin: z
    .string()
    .superRefine((pin, ctx) => {
      const err = skillPinError(pin)
      if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
    })
    .nullable()
    .default(null),
  trust: z.enum(['official', 'community', 'local']).default('community'),
  /** Role names this skill is curated for. */
  roles: z.array(z.string()).default([]),
  /** Why this skill is in the catalog. */
  why: z.string().default(''),
  /** Where the entry was discovered (e.g. 'VoltAgent/awesome-agent-skills'). */
  discoveredFrom: z.string().default(''),
})
export type SkillRegistryEntry = z.output<typeof SkillRegistryEntrySchema>

export function registryPath(catalogDir: string): string {
  return join(catalogDir, 'skills', 'registry.json')
}

export function vendorDir(catalogDir: string, name: string): string {
  return join(catalogDir, 'skills', 'vendor', name)
}

/** Read and validate catalog/skills/registry.json. Missing file -> []. */
export function loadSkillRegistry(catalogDir: string): SkillRegistryEntry[] {
  const file = registryPath(catalogDir)
  if (!existsSync(file)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const result = z.array(SkillRegistryEntrySchema).safeParse(raw)
  if (!result.success) {
    throw new Error(`invalid skill registry in ${file}: ${result.error.message}`)
  }
  return result.data
}

// ---------------------------------------------------------------------------
// Pinning & vendoring
// ---------------------------------------------------------------------------

/**
 * Resolve the current HEAD commit of a skill's source repo, for pinning.
 * Rejects sources that are not plain git URLs (see skillSourceError) before
 * shelling out. Returns null when the remote cannot be reached or reports no
 * HEAD.
 */
export async function resolveSkillPin(
  source: string,
  options: SkillGitOptions = {}
): Promise<string | null> {
  assertValid(skillSourceError(source, options.allowFileUrls ?? false))
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'protocol.ext.allow=never', 'ls-remote', '--', source, 'HEAD'],
      {
        timeout: 10_000,
        encoding: 'utf8',
      }
    )
    const sha = stdout.split('\n')[0]?.split('\t')[0]?.trim()
    return sha && SKILL_PIN_RE.test(sha) ? sha : null
  } catch {
    return null
  }
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  // ext:: (and other helper transports) can run arbitrary commands; forbid
  // them even if a source slipped past validation.
  await execFileAsync('git', ['-c', 'protocol.ext.allow=never', ...args], {
    cwd,
    timeout: 120_000,
    encoding: 'utf8',
  })
}

/**
 * Fetch the skill at its pinned commit (or current HEAD when unpinned) into
 * catalog/skills/vendor/<name>/ and return the destination path. Only the
 * entry's `path` subtree is copied; the vendored copy is what workers get, so
 * what runs is exactly what was reviewed at vendoring time.
 *
 * All entry fields are re-validated here (registry entries may come from
 * untrusted catalogs): the name must be a single path segment, the source a
 * plain git URL, the pin a full hex sha, and the path a relative subtree that
 * stays inside the checkout. `--` separates every positional git argument
 * from options so no field can be parsed as a flag.
 */
export async function vendorSkill(
  entry: SkillRegistryEntry,
  catalogDir: string,
  options: SkillGitOptions = {}
): Promise<string> {
  assertValid(skillNameError(entry.name))
  assertValid(skillSourceError(entry.source, options.allowFileUrls ?? false))
  if (entry.pin !== null) assertValid(skillPinError(entry.pin))
  assertValid(skillPathError(entry.path))

  const dest = vendorDir(catalogDir, entry.name)
  assertContained(join(catalogDir, 'skills', 'vendor'), dest, `vendor destination for '${entry.name}'`)

  const tmp = mkdtempSync(join(tmpdir(), 'maop-vendor-'))
  try {
    await git(tmp, 'init', '--quiet')
    await git(tmp, 'remote', 'add', '--', 'origin', entry.source)
    await git(tmp, 'fetch', '--quiet', '--depth', '1', 'origin', '--', entry.pin ?? 'HEAD')
    await git(tmp, 'checkout', '--quiet', 'FETCH_HEAD', '--')

    const src = entry.path ? assertContained(tmp, join(tmp, entry.path), `skill ${entry.name}: path`) : tmp
    if (!existsSync(src)) {
      throw new Error(`skill ${entry.name}: path '${entry.path}' not found in ${entry.source}`)
    }
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    const gitDir = join(tmp, '.git')
    cpSync(src, dest, {
      recursive: true,
      filter: (p) => p !== gitDir && !p.startsWith(gitDir + sep),
    })
    return dest
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Workspace installation
// ---------------------------------------------------------------------------

/**
 * Copy the vendored skills a role declares into <workspace>/.claude/skills/,
 * where the runner's agent discovers them. Skills that have not been vendored
 * yet are skipped — vendoring is a curation step, not a run-time download.
 * Skill names are validated (single path segment) so a role config cannot
 * point the pre-copy delete or the copy outside the workspace skills dir.
 */
export async function installSkillsIntoWorkspace(
  role: RoleConfig,
  catalogDir: string,
  workspaceDir: string
): Promise<string[]> {
  const installed: string[] = []
  const skillsRoot = join(workspaceDir, '.claude', 'skills')
  for (const skill of role.skills) {
    const nameErr = skillNameError(skill.name)
    if (nameErr) throw new Error(`role '${role.name}': ${nameErr}`)
    const src = vendorDir(catalogDir, skill.name)
    if (!existsSync(src)) continue
    const dest = join(skillsRoot, skill.name)
    assertContained(skillsRoot, dest, `install destination for '${skill.name}'`)
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dest, { recursive: true })
    cpSync(src, dest, { recursive: true })
    installed.push(skill.name)
  }
  return installed
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

/**
 * Supply-chain and completeness warnings for the catalog. Returns one line
 * per finding; an empty array means the catalog is clean.
 */
export function auditCatalog(catalogDir: string): string[] {
  const warnings: string[] = []
  const registry = loadSkillRegistry(catalogDir)
  const registryNames = new Set(registry.map((e) => e.name))
  const catalog = loadCatalog(catalogDir)

  for (const entry of registry) {
    if (!entry.pin) {
      warnings.push(`skill '${entry.name}' is unpinned (${entry.source}); run 'maop catalog pin'`)
    }
    const vendored = vendorDir(catalogDir, entry.name)
    if (!existsSync(vendored)) {
      warnings.push(`skill '${entry.name}' has no vendored copy; run 'maop catalog vendor'`)
    } else if (!existsSync(join(vendored, 'SKILL.md'))) {
      warnings.push(`skill '${entry.name}' vendored copy is missing SKILL.md (${vendored})`)
    }
  }

  for (const role of catalog.listRoles()) {
    if (!existsSync(join(role.dir, 'instructions.md'))) {
      warnings.push(`role '${role.config.name}' has no instructions.md (${role.dir})`)
    }
    for (const skill of role.config.skills) {
      if (!registryNames.has(skill.name)) {
        warnings.push(
          `role '${role.config.name}' references skill '${skill.name}' that is not in the registry`
        )
      }
    }
  }

  return warnings
}
