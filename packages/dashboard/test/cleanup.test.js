// @vitest-environment happy-dom
//
// The Storage view: preview grouped by project and age with skip reasons,
// a confirmation that states what is deleted and what is protected, and an
// apply that sends exactly the previewed parameters.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const preview = {
  generatedAt: '2026-11-29T00:00:00.000Z',
  cutoff: '2026-10-30T00:00:00.000Z',
  states: ['done', 'canceled', 'superseded'],
  project: 'alpha',
  include: { records: true, workers: true, workspaces: true },
  workerCutoff: '2026-10-30T00:00:00.000Z',
  groups: [
    {
      project: 'alpha', name: 'Alpha', status: 'active', activeTasks: 2,
      buckets: [{ label: '30–90 days', tasks: 1, workspaces: 1, workspaceBytes: 2048 }],
      tasks: [{ id: 't1', title: 'Old <b>work</b>', state: 'done', project: 'alpha', parentId: null, updatedAt: '2026-10-01T00:00:00.000Z', bucket: '30–90 days' }],
      skipped: [{ id: 't2', title: 'Waiting on owner', state: 'done', project: 'alpha', parentId: null, updatedAt: '2026-10-01T00:00:00.000Z', bucket: '30–90 days', reason: 'pending decision' }],
      workspaces: [
        { name: 't1', path: '/ws/t1', taskId: 't1', kind: 'execute', project: 'alpha', bytes: 2048, agedFrom: '2026-10-01T00:00:00.000Z', bucket: '30–90 days', reclaimable: true, reason: null },
        { name: 't3', path: '/ws/t3', taskId: 't3', kind: 'execute', project: 'alpha', bytes: 9, agedFrom: '2026-10-01T00:00:00.000Z', bucket: '30–90 days', reclaimable: false, reason: 'holds the only copy of commit abc1234567 (task/t3)' },
      ],
      reclaimableBytes: 2048,
    },
  ],
  counts: { tasks: 1, events: 3 },
  workers: [{ id: 'agent:old', name: 'old', heartbeatAt: '2026-10-01T00:00:00.000Z', projects: ['alpha'], removable: true, reason: null }],
  storage: null,
  totals: { tasks: 1, skipped: 1, rows: 4, workers: 1, workspaces: 1, workspaceBytes: 2048, keptWorkspaces: 1 },
}

const storage = {
  database: { path: '/db', bytes: 4096, walBytes: 1024, totalBytes: 5120 },
  workspaces: { dir: '/ws', totalBytes: 2057, hubBytes: 0, byProject: [{ project: 'alpha', name: 'Alpha', status: 'active', count: 2, bytes: 2057 }] },
}
const retention = {
  globalDays: null,
  projects: [{ id: 'alpha', name: 'Alpha', status: 'active', retentionDays: null, effectiveDays: null, purgedBefore: null }],
  lastRuns: [],
}

let calls
const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<main id="view"></main><div id="toasts"></div>'
  localStorage.setItem('maop.name', 'owner')
  calls = []
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    calls.push({ url, init })
    if (url === '/api/storage') return json(storage)
    if (url === '/api/retention') return json(retention)
    if (url.startsWith('/api/cleanup/preview')) return json(preview)
    if (url === '/api/cleanup/apply') return json({ preview, purge: { taskIds: ['t1'] }, removedWorkers: ['agent:old'], removedWorkspaces: [{ path: '/ws/t1', bytes: 2048 }], keptAtApply: [], freedBytes: 2048, vacuumed: false })
    return json({ error: 'not found' }, 404)
  }))
})
afterEach(() => vi.unstubAllGlobals())

it('previews by project and age, confirms exactly, and applies the previewed parameters', async () => {
  const { renderStorage, confirmationText } = await import('../public/cleanup.js')
  const view = document.getElementById('view')
  await renderStorage(view, () => true)
  expect(view.textContent).toContain('4.0 KB file') // database sizes shown
  expect(view.textContent).toContain('Alpha')

  view.querySelector('#cl-project').value = 'alpha'
  view.querySelector('#cl-project').dispatchEvent(new Event('change', { bubbles: true }))
  view.querySelector('#cl-preview').click()
  await flush()
  await flush()
  const previewCall = calls.find((c) => c.url.startsWith('/api/cleanup/preview'))
  expect(previewCall.url).toContain('project=alpha')
  expect(previewCall.url).toContain('olderThan=30d')
  expect(view.innerHTML).toContain('30–90 days')
  expect(view.innerHTML).toContain('Old &lt;b&gt;work&lt;/b&gt;') // escaped
  expect(view.textContent).toContain('pending decision')
  expect(view.textContent).toContain('holds the only copy of commit')

  const text = confirmationText(preview)
  expect(text.lines[0]).toBe('Delete 1 finished task record with all their history (4 rows)')
  expect(text.lines).toContain('Remove 1 workspace directory (2.0 KB)')
  expect(text.kept).toContain('Waiting on owner: pending decision')
  expect(text.kept.some((k) => k.startsWith('t3: holds the only copy'))).toBe(true)

  view.querySelector('#cl-apply').click()
  await flush()
  const dlg = document.querySelector('dialog')
  expect(dlg.textContent).toContain('Protected — not touched')
  dlg.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flush()
  await flush()
  const apply = calls.find((c) => c.url === '/api/cleanup/apply')
  const body = JSON.parse(apply.init.body)
  expect(body).toMatchObject({ project: 'alpha', olderThan: '30d', records: '1', workers: '1', workspaces: '1', by: 'human:owner' })
  await flush()
  expect(view.textContent).toContain('Cleaned up')
})

it('published results: a checkbox opts in, and the confirmation names what is forgotten', async () => {
  const { renderStorage, confirmationText } = await import('../public/cleanup.js')
  const view = document.getElementById('view')
  await renderStorage(view, () => true)
  const box = view.querySelector('[data-cl-inc="includePublished"]')
  expect(box.checked).toBe(false)
  box.checked = true
  box.dispatchEvent(new Event('change', { bubbles: true }))
  view.querySelector('#cl-preview').click()
  await flush()
  await flush()
  expect(calls.find((c) => c.url.startsWith('/api/cleanup/preview')).url).toContain('includePublished=1')
  const withPublished = { ...preview, groups: [{ ...preview.groups[0], publishedForgotten: [{ id: 'r1', title: 'Shipped', branch: 'maop/shipped-abc123' }] }] }
  expect(confirmationText(withPublished).lines).toContain('Forget published result "Shipped" (branch maop/shipped-abc123 stays in the repository)')
})
