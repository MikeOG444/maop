// @vitest-environment happy-dom
//
// The Metrics drill-down: the address carries scope + range, drilling keeps
// the range, the breadcrumb goes back up, the retention notice and coverage
// text are shown.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const totals = (tasks, runs, costRecorded, pass = 0, fail = 0) => ({
  tasks: { total: tasks, byState: { done: tasks } },
  runs: { total: runs, costRecorded, tokensRecorded: costRecorded, durationMs: 61_000, costUsd: 0.5, inputTokens: 1200, outputTokens: 300 },
  verifications: { total: pass + fail, pass, fail },
})

const ALL = {
  range: { from: '2026-11-22T00:00:00.000Z', to: null },
  scope: { level: 'all', project: null, prd: null },
  totals: totals(5, 15, 12, 2, 1),
  breakdown: {
    level: 'project',
    rows: [
      { kind: 'project', id: 'alpha', label: 'Alpha <b>', archived: false, drill: { project: 'alpha' }, totals: totals(3, 10, 8, 2, 0) },
      { kind: 'project', id: 'old', label: 'Old', archived: true, drill: { project: 'old' }, totals: totals(2, 5, 4, 0, 1) },
    ],
  },
  retention: { limited: true, purgedBefore: '2026-11-01T12:00:00.000Z', projects: [], partial: true, message: 'Detail before Nov 1, 2026 was cleaned up in some projects; totals for this range may be incomplete.' },
}

const PRD = {
  ...ALL,
  scope: { level: 'prd', project: { id: 'alpha', name: 'Alpha', archived: false }, prd: { id: 't_root', title: 'Payments PRD', state: 'executing' } },
  breakdown: { level: 'subtree', rows: [{ kind: 'self', id: 't_root', label: 'PRD task itself', state: 'executing', totals: totals(1, 1, 1) }, { kind: 'subtree', id: 't_kid', label: 'API', state: 'done', totals: totals(4, 14, 11) }] },
  retention: { limited: false, purgedBefore: null, projects: [], message: null },
}

let calls
const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<main id="view"></main><div id="toasts"></div>'
  calls = []
  vi.stubGlobal('fetch', vi.fn((url) => {
    calls.push(url)
    if (url.startsWith('/api/metrics/scoped')) return json(new URL(url, 'http://x').searchParams.get('prd') ? PRD : ALL)
    if (url.startsWith('/api/metrics')) return json({ roles: [], recentRuns: [] })
    return json({ error: 'not found' }, 404)
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function render(query) {
  const mod = await import('../public/metrics.js')
  mod.initMetrics({ taskHref: (id) => `#metrics?${query}&task=${id}` })
  const view = document.getElementById('view')
  await mod.renderMetricsView(view, query, () => true)
  return { mod, view }
}

it('round-trips the address and keeps the range while drilling', async () => {
  const mod = await import('../public/metrics.js')
  const s = mod.parseMetricsQuery('project=alpha&prd=t1&range=30d')
  expect(s).toEqual({ project: 'alpha', prd: 't1', range: '30d', from: null, to: null })
  expect(mod.metricsHash(s)).toBe('#metrics?project=alpha&prd=t1&range=30d')
  expect(mod.parseMetricsQuery('').range).toBe('7d')
  expect(mod.parseMetricsQuery('range=custom&from=2026-11-01&to=bogus')).toMatchObject({ from: '2026-11-01', to: null })
  const b = mod.rangeBounds({ range: '24h' }, Date.parse('2026-11-29T00:00:00Z'))
  expect(b).toEqual({ from: '2026-11-28T00:00:00.000Z', to: null })
  expect(mod.rangeBounds({ range: 'all' })).toEqual({ from: null, to: null })
})

it('All projects: tiles, coverage, retention notice, escaped drill rows that keep the range', async () => {
  const { view } = await render('range=30d')
  const scoped = calls.find((u) => u.startsWith('/api/metrics/scoped'))
  expect(new URL(scoped, 'http://x').searchParams.get('from')).toBeTruthy()
  const day = new Date('2026-11-01T12:00:00.000Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  expect(view.querySelector('.retention-note').textContent).toBe(`Detail before ${day} was cleaned up in some projects; totals for this range may be incomplete.`)
  expect(view.textContent).toContain('Cost and tokens recorded for 12 of 15 runs')
  expect(view.querySelector('.crumbs [aria-current="page"]').textContent).toBe('All projects')
  const links = [...view.querySelectorAll('table.breakdown tbody a')].map((a) => a.getAttribute('href'))
  expect(links).toEqual(['#metrics?project=alpha&range=30d', '#metrics?project=old&range=30d'])
  expect(view.querySelector('table.breakdown').innerHTML).toContain('Alpha &lt;b&gt;')
  expect(view.querySelector('table.breakdown').textContent).toContain('archived')
  expect(view.querySelector('[aria-current="true"]').textContent).toBe('30 days')
  expect(view.querySelector('details[data-okey="metrics-legacy"]')).toBeTruthy()
})

it('PRD: breadcrumb goes back up with the same range; subtree rows open the task', async () => {
  const { view } = await render('project=alpha&prd=t_root&range=custom&from=2026-11-01&to=2026-11-20')
  const crumbs = [...view.querySelectorAll('.crumbs a')].map((a) => [a.textContent, a.getAttribute('href')])
  expect(crumbs).toEqual([
    ['All projects', '#metrics?range=custom&from=2026-11-01&to=2026-11-20'],
    ['Alpha', '#metrics?project=alpha&range=custom&from=2026-11-01&to=2026-11-20'],
  ])
  expect(view.querySelector('.crumbs [aria-current="page"]').textContent).toBe('Payments PRD')
  expect(view.querySelector('.retention-note')).toBeNull()
  expect(view.querySelector('table.breakdown tbody a').getAttribute('href')).toContain('task=t_kid')
  const form = view.querySelector('form[data-metrics-custom]')
  expect(form.elements.from.value).toBe('2026-11-01')
  form.elements.to.value = '2026-11-25'
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  expect(location.hash).toBe('#metrics?project=alpha&prd=t_root&range=custom&from=2026-11-01&to=2026-11-25')
})

it('an unknown scope says so and links back to all projects', async () => {
  vi.stubGlobal('fetch', vi.fn(() => json({ error: "unknown project 'gone'" }, 404)))
  const { view } = await render('project=gone&range=7d')
  expect(view.textContent).toContain("unknown project 'gone'")
  expect(view.querySelector('.empty a').getAttribute('href')).toBe('#metrics?range=7d')
})
