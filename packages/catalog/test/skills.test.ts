import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RoleConfigSchema } from '@maop/core'
import {
  installSkillsIntoWorkspace,
  resolveSkillPin,
  SkillRegistryEntrySchema,
  vendorSkill,
  type SkillRegistryEntry,
} from '../src/skills.ts'

// ---------------------------------------------------------------------------
// Fixture: a local git repo with a skill subtree, served over file:// in the
// tests that exercise the happy path (allowFileUrls is a test-only escape
// hatch; production rejects file:// everywhere).
// ---------------------------------------------------------------------------

let fixturesDir: string
let repoDir: string
let repoUrl: string
let headSha: string

function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

beforeAll(() => {
  fixturesDir = mkdtempSync(join(tmpdir(), 'maop-skilltest-'))
  repoDir = join(fixturesDir, 'fixture-repo')
  mkdirSync(join(repoDir, 'skills', 'demo'), { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), '# fixture\n')
  writeFileSync(join(repoDir, 'skills', 'demo', 'SKILL.md'), '# demo skill\n')
  gitIn(repoDir, 'init', '--quiet')
  gitIn(repoDir, 'add', '.')
  gitIn(
    repoDir,
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'user.name=test',
    'commit',
    '--quiet',
    '-m',
    'init'
  )
  headSha = gitIn(repoDir, 'rev-parse', 'HEAD').trim()
  repoUrl = pathToFileURL(repoDir).href
})

afterAll(() => {
  rmSync(fixturesDir, { recursive: true, force: true })
})

/** A structurally complete entry the tests mutate; bypasses the zod schema on
 * purpose so the use-site (defense-in-depth) validation is what gets tested. */
function entryWith(overrides: Partial<SkillRegistryEntry>): SkillRegistryEntry {
  return {
    name: 'demo',
    source: 'https://example.com/owner/repo',
    path: '',
    pin: null,
    trust: 'community',
    roles: [],
    why: '',
    discoveredFrom: '',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Registry-load validation (zod refinements)
// ---------------------------------------------------------------------------

describe('SkillRegistryEntrySchema', () => {
  const valid = {
    name: 'brainstorming',
    source: 'https://github.com/obra/superpowers',
    path: 'skills/brainstorming',
    pin: 'a'.repeat(40),
  }

  it('accepts a well-formed entry', () => {
    expect(SkillRegistryEntrySchema.safeParse(valid).success).toBe(true)
    expect(
      SkillRegistryEntrySchema.safeParse({ ...valid, source: 'ssh://git@host/repo.git' }).success
    ).toBe(true)
    expect(
      SkillRegistryEntrySchema.safeParse({ ...valid, source: 'git@github.com:owner/repo.git' })
        .success
    ).toBe(true)
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, pin: null }).success).toBe(true)
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, path: '' }).success).toBe(true)
  })

  it.each(['../evil', '-x', 'a/b', '.hidden', 'a b', ''])('rejects name %j', (name) => {
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, name }).success).toBe(false)
  })

  it.each([
    'ext::sh -c "touch /tmp/pwned"',
    'fd::17',
    '--upload-pack=/tmp/pwn',
    '-oProxyCommand=evil',
    'file:///etc',
    'http://insecure.example.com/repo',
    '/local/path',
    'https://host/repo with space',
  ])('rejects source %j', (source) => {
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, source }).success).toBe(false)
  })

  it.each([
    '--upload-pack=/tmp/pwn',
    'HEAD',
    'abc123', // too short
    'A'.repeat(40), // uppercase hex
    'g'.repeat(40), // not hex
  ])('rejects pin %j', (pin) => {
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, pin }).success).toBe(false)
  })

  it.each(['../outside', 'a/../../b', '/etc', 'C:stuff', 'a\\b'])('rejects path %j', (path) => {
    expect(SkillRegistryEntrySchema.safeParse({ ...valid, path }).success).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// resolveSkillPin
// ---------------------------------------------------------------------------

describe('resolveSkillPin', () => {
  it('rejects ext:: and option-shaped sources before shelling out', async () => {
    await expect(resolveSkillPin('ext::sh -c id')).rejects.toThrow(/invalid skill source/)
    await expect(resolveSkillPin('--upload-pack=/tmp/pwn')).rejects.toThrow(/invalid skill source/)
  })

  it('rejects file:// sources unless allowFileUrls is set', async () => {
    await expect(resolveSkillPin(repoUrl)).rejects.toThrow(/invalid skill source/)
  })

  it('resolves a 40-hex sha from a file:// fixture with allowFileUrls', async () => {
    const sha = await resolveSkillPin(repoUrl, { allowFileUrls: true })
    expect(sha).toBe(headSha)
  })
})

// ---------------------------------------------------------------------------
// vendorSkill
// ---------------------------------------------------------------------------

describe('vendorSkill', () => {
  it.each(['../evil', '-x', 'a/b'])('rejects malicious name %j', async (name) => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    try {
      await expect(vendorSkill(entryWith({ name }), catalogDir)).rejects.toThrow(
        /invalid skill name/
      )
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })

  it('rejects ext:: and leading-dash sources at the use site', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    try {
      await expect(
        vendorSkill(entryWith({ source: 'ext::sh -c "touch /tmp/pwned"' }), catalogDir)
      ).rejects.toThrow(/invalid skill source/)
      await expect(
        vendorSkill(entryWith({ source: '--upload-pack=/tmp/pwn' }), catalogDir)
      ).rejects.toThrow(/invalid skill source/)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })

  it('rejects file:// sources unless allowFileUrls is set', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    try {
      await expect(vendorSkill(entryWith({ source: repoUrl }), catalogDir)).rejects.toThrow(
        /invalid skill source/
      )
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })

  it('rejects an option-shaped pin even for an otherwise valid local source', async () => {
    // Regression for the verified exploit: pin='--upload-pack=<program>' with a
    // file-transport source was argument-injected into `git fetch` and executed
    // the program locally. The pin must be validated before any git call.
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    const marker = join(fixturesDir, 'pwned-marker')
    const payload = join(fixturesDir, 'payload.sh')
    writeFileSync(payload, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    try {
      await expect(
        vendorSkill(entryWith({ source: repoUrl, pin: `--upload-pack=${payload}` }), catalogDir, {
          allowFileUrls: true,
        })
      ).rejects.toThrow(/invalid skill pin/)
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })

  it('rejects path traversal in entry.path', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    try {
      await expect(
        vendorSkill(entryWith({ source: repoUrl, path: '../../../../etc' }), catalogDir, {
          allowFileUrls: true,
        })
      ).rejects.toThrow(/invalid skill path/)
      await expect(
        vendorSkill(entryWith({ source: repoUrl, path: '/etc' }), catalogDir, {
          allowFileUrls: true,
        })
      ).rejects.toThrow(/invalid skill path/)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })

  it('vendors the pinned subtree from a file:// fixture with allowFileUrls', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    try {
      const entry = entryWith({ source: repoUrl, path: 'skills/demo', pin: headSha })
      const dest = await vendorSkill(entry, catalogDir, { allowFileUrls: true })
      expect(dest).toBe(join(catalogDir, 'skills', 'vendor', 'demo'))
      expect(existsSync(join(dest, 'SKILL.md'))).toBe(true)
      // Only the subtree, not the repo root or its .git, is copied.
      expect(existsSync(join(dest, 'README.md'))).toBe(false)
      expect(existsSync(join(dest, '.git'))).toBe(false)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// installSkillsIntoWorkspace
// ---------------------------------------------------------------------------

describe('installSkillsIntoWorkspace', () => {
  function role(skillName: string) {
    return RoleConfigSchema.parse({
      name: 'tester',
      skills: [{ name: skillName, source: 'https://example.com/owner/repo' }],
    })
  }

  it('rejects traversal-bearing skill names instead of deleting outside the workspace', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    const workspaceDir = mkdtempSync(join(tmpdir(), 'maop-ws-'))
    const victim = join(workspaceDir, 'victim.txt')
    writeFileSync(victim, 'do not delete\n')
    try {
      await expect(
        installSkillsIntoWorkspace(role('../../victim.txt'), catalogDir, workspaceDir)
      ).rejects.toThrow(/invalid skill name/)
      expect(existsSync(victim)).toBe(true)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  })

  it('installs a vendored skill into <workspace>/.claude/skills/<name>', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    const workspaceDir = mkdtempSync(join(tmpdir(), 'maop-ws-'))
    try {
      const entry = entryWith({ source: repoUrl, path: 'skills/demo', pin: headSha })
      await vendorSkill(entry, catalogDir, { allowFileUrls: true })
      const installed = await installSkillsIntoWorkspace(role('demo'), catalogDir, workspaceDir)
      expect(installed).toEqual(['demo'])
      expect(existsSync(join(workspaceDir, '.claude', 'skills', 'demo', 'SKILL.md'))).toBe(true)
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  })

  it('skips skills that have not been vendored', async () => {
    const catalogDir = mkdtempSync(join(tmpdir(), 'maop-cat-'))
    const workspaceDir = mkdtempSync(join(tmpdir(), 'maop-ws-'))
    try {
      const installed = await installSkillsIntoWorkspace(role('demo'), catalogDir, workspaceDir)
      expect(installed).toEqual([])
    } finally {
      rmSync(catalogDir, { recursive: true, force: true })
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  })
})
