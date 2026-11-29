import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig, MaopConfigSchema } from '../src/index.ts'

const POOL_DEFAULTS = {
  enabled: false,
  maxWorkers: 2,
  runner: 'claude',
  roles: 'all',
  idleStopMs: 120_000,
  pollMs: 1000,
}

let tmp: string | null = null

afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = null
})

describe('pool config', () => {
  it('config.pool is always present after parse, with defaults, when the key is absent', () => {
    expect(MaopConfigSchema.parse({}).pool).toEqual(POOL_DEFAULTS)
  })

  it('an explicit partial pool object gets the remaining defaults filled', () => {
    const cfg = MaopConfigSchema.parse({ pool: { enabled: true, maxWorkers: 4 } })
    expect(cfg.pool).toEqual({ ...POOL_DEFAULTS, enabled: true, maxWorkers: 4 })
  })

  it('accepts a role list and the other runners', () => {
    const cfg = MaopConfigSchema.parse({ pool: { runner: 'mock', roles: ['planner', 'implementer'] } })
    expect(cfg.pool.runner).toBe('mock')
    expect(cfg.pool.roles).toEqual(['planner', 'implementer'])
  })

  it('rejects out-of-range values', () => {
    expect(() => MaopConfigSchema.parse({ pool: { maxWorkers: 0 } })).toThrow()
    expect(() => MaopConfigSchema.parse({ pool: { idleStopMs: 999 } })).toThrow()
    expect(() => MaopConfigSchema.parse({ pool: { pollMs: 99 } })).toThrow()
    expect(() => MaopConfigSchema.parse({ pool: { runner: 'other' } })).toThrow()
  })

  it('loadConfig keeps working on a maop.config.json with no pool key', () => {
    tmp = mkdtempSync(join(tmpdir(), 'maop-config-'))
    writeFileSync(join(tmp, 'maop.config.json'), JSON.stringify({ project: 'demo', port: 4123 }))
    const cfg = loadConfig(tmp)
    expect(cfg.project).toBe('demo')
    expect(cfg.port).toBe(4123)
    expect(cfg.pool).toEqual(POOL_DEFAULTS)
  })

  it('loadConfig fills defaults around an explicit partial pool object', () => {
    tmp = mkdtempSync(join(tmpdir(), 'maop-config-'))
    writeFileSync(join(tmp, 'maop.config.json'), JSON.stringify({ pool: { enabled: true, runner: 'herder' } }))
    const cfg = loadConfig(tmp)
    expect(cfg.pool).toEqual({ ...POOL_DEFAULTS, enabled: true, runner: 'herder' })
  })
})
