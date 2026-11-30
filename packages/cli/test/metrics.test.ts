// `maop metrics --json` and GET /api/metrics/scoped produce identical numbers
// for the same inputs, at every drill-down level.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig, MaopConfigSchema, purgedBeforeKey, Store, type ScopedMetrics } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { createApp } from '@maop/orchestrator'
import { runCli } from '../src/index.ts'
import { resolveRange } from '../src/commands/metrics.ts'
import { CliError } from '../src/args.ts'
import { RANGE, seedMetrics, stable } from '../../core/test/metrics.fixture.ts'

let dir: string
let cwd: string

beforeEach(() => {
  cwd = process.cwd()
  dir = mkdtempSync(join(tmpdir(), 'maop-cli-metrics-'))
  writeFileSync(join(dir, 'maop.config.json'), '{}\n')
  mkdirSync(join(dir, '.maop'), { recursive: true })
  const store = new Store(loadConfig(dir).dbPath)
  seedMetrics(store)
  store.close()
  process.chdir(dir)
})
afterEach(() => {
  process.chdir(cwd)
  rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function cli(argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')))
  const code = await runCli(['metrics', ...argv])
  vi.restoreAllMocks()
  return { code, out: lines.join('\n') }
}

async function api(qs: Record<string, string>): Promise<ScopedMetrics> {
  const store = new Store(loadConfig(dir).dbPath)
  try {
    scaffoldDefaultCatalog(join(dir, 'catalog'))
    const app = createApp({ config: { ...MaopConfigSchema.parse({}), root: dir }, store, catalog: loadCatalog(join(dir, 'catalog')) })
    const res = await app.request(`/api/metrics/scoped?${new URLSearchParams(qs)}`)
    expect(res.status).toBe(200)
    return (await res.json()) as ScopedMetrics
  } finally {
    store.close()
  }
}

describe('maop metrics', () => {
  it('--json equals the API at All, Project and PRD level', async () => {
    const scopes: [string[], Record<string, string>][] = [
      [[], {}],
      [['--project', 'alpha'], { project: 'alpha' }],
      [['--project', 'beta'], { project: 'beta' }],
      [['--prd', 'A1'], { prd: 'A1' }],
      [['--project', 'alpha', '--prd', 'A2'], { project: 'alpha', prd: 'A2' }],
    ]
    for (const [flags, qs] of scopes) {
      const { code, out } = await cli(['--from', RANGE.from, '--to', RANGE.to, '--json', ...flags])
      expect(code).toBe(0)
      const fromCli = JSON.parse(out) as ScopedMetrics
      expect(stable(fromCli)).toEqual(stable(await api({ from: RANGE.from, to: RANGE.to, ...qs })))
    }
    const all = JSON.parse((await cli(['--from', RANGE.from, '--to', RANGE.to, '--json'])).out) as ScopedMetrics
    expect(all.totals.tasks.total).toBe(10)
    // the configured project ('default') is always registered, so it is listed with zero activity
    expect(all.breakdown.rows.map((r) => r.id)).toEqual(['alpha', 'default', 'beta', 'gamma'])
  })

  it('prints totals, coverage, the breakdown and the retention notice', async () => {
    const { code, out } = await cli(['--project', 'alpha', '--from', RANGE.from, '--to', RANGE.to])
    expect(code).toBe(0)
    expect(out).toContain('Project Alpha (alpha)')
    expect(out).toContain('cost and tokens recorded for 4 of 6 runs')
    expect(out).toContain('BY PRD')
    expect(out).toContain('Tasks outside any PRD')
    expect(out).not.toContain('cleaned up')

    const store = new Store(loadConfig(dir).dbPath)
    store.projects.setSetting(purgedBeforeKey('alpha'), '2026-11-05T12:00:00.000Z', 'test')
    store.close()
    // dated in the local time zone, like the range line
    const day = new Date('2026-11-05T12:00:00.000Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    const scoped = (await cli(['--project', 'alpha', '--from', RANGE.from])).out
    expect(scoped).toContain(`Detail before ${day} was cleaned up; totals for this range may be incomplete.`)
    expect(scoped).toContain(new Date(RANGE.from).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }))
    // All projects: only alpha was cleaned up
    expect((await cli(['--from', RANGE.from])).out).toContain(`Detail before ${day} was cleaned up in some projects;`)
    expect((await cli(['--project', 'beta', '--from', RANGE.from])).out).not.toContain('cleaned up')
    expect((await cli(['--project', 'alpha', '--from', '2026-11-06T00:00:00Z'])).out).not.toContain('cleaned up')
  })

  it('refuses bad input with a one-line error', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await runCli(['metrics', '--from', 'garbage'])).toBe(1)
    expect(await runCli(['metrics', '--range', '1w'])).toBe(1)
    expect(await runCli(['metrics', '--range', '7d', '--from', RANGE.from])).toBe(1)
    expect(await runCli(['metrics', '--project', 'nope'])).toBe(1)
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toMatch(/unknown project 'nope'/)
  })

  it('resolves range presets to a window ending now', () => {
    const now = Date.parse(RANGE.to)
    expect(resolveRange({ range: '30d' }, now)).toEqual({ from: '2026-10-21T00:00:00.000Z', to: undefined })
    expect(resolveRange({ range: 'all' }, now)).toEqual({ from: undefined, to: undefined })
    expect(resolveRange({}, now).from).toBe('2026-11-13T00:00:00.000Z')
    expect(() => resolveRange({ range: 'x' })).toThrow(CliError)
  })
})
