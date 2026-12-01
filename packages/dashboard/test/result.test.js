// @vitest-environment happy-dom
//
// The PRD page's code result: the published branch, base, commit and the
// commands to open it, and the merge button posting the owner's request.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
const VIEW = {
  prd: { id: 't_root', title: 'Greeting', state: 'done' },
  project: { id: 'app', name: 'app', path: '/repo' },
  status: 'published',
  message: 'Verified and published to /repo as maop/greeting-abc123.',
  repo: '/repo',
  base: { branch: 'main', commit: 'b'.repeat(40) },
  commit: 'c'.repeat(40),
  hubBranch: 'maop/integrate/t_root',
  published: { branch: 'maop/greeting-abc123', commit: 'c'.repeat(40), at: '2026-11-29T00:00:00.000Z' },
  delivery: { id: 'd_1', summary: 's', attempt: 1, links: [{ taskId: 't_a', title: 'Add greet', deliveryId: 'd_a', summary: 's' }] },
  verification: { id: 'v_1', verdict: 'pass', by: 'agent:v', at: 'now', evidence: null, criteria: [{ criterion: 'works', status: 'pass', evidence: 'ran it' }] },
  checks: [{ name: 'integration', status: 'pass' }],
  diff: { stat: ' src/greet.js | 2 ++', files: [{ path: 'src/greet.js', added: 2, removed: 0 }], diff: null, truncated: false, bytes: 0 },
  workspace: '/ws/t_root.integrate',
  remotes: [],
  conflict: null,
  actions: [],
  commands: { switch: 'git -C /repo switch maop/greeting-abc123', diff: 'git -C /repo diff bbbbbbbbbbbb..maop/greeting-abc123', log: null, open: 'code /ws/t_root.integrate', merge: 'maop result t_root merge', push: 'maop result t_root push' },
}

let posts
beforeEach(() => {
  vi.resetModules()
  posts = []
  document.body.innerHTML = '<main id="view"></main><div id="toasts"></div>'
  localStorage.setItem('maop.name', 'owner')
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    if (url === '/api/prds/t_root/result') return json(VIEW)
    if (url === '/api/prds/t_root/result/merge') {
      posts.push(JSON.parse(String(init.body)))
      return json({ action: { status: 'succeeded', result: { fastForward: true } }, reused: false, result: { ...VIEW, message: 'merged' } })
    }
    return json({ error: 'not found' }, 404)
  }))
})
afterEach(() => vi.unstubAllGlobals())

it('shows where the result is and posts merge only when the owner clicks it', async () => {
  const { resultSlotHtml, refreshResult } = await import('../public/result.js')
  document.getElementById('view').innerHTML = resultSlotHtml('t_root')
  await refreshResult('t_root', true)
  const el = document.getElementById('code-result')
  expect(el.textContent).toContain('maop/greeting-abc123')
  expect(el.textContent).toContain('main @ bbbbbbbbbbbb')
  expect(el.textContent).toContain('git -C /repo switch maop/greeting-abc123')
  expect(el.textContent).toContain('code /ws/t_root.integrate')
  // the integration checkout is MAOP's own: the owner is told not to edit it
  expect(el.textContent).toContain('/ws/t_root.integrate (rebuilt by MAOP on each attempt — don’t edit here)')
  expect(el.querySelector('[data-result-action="push"]').disabled).toBe(true) // no remote yet
  expect(posts).toEqual([])
  el.querySelector('[data-result-action="merge"]').click()
  await vi.waitFor(() => expect(posts).toEqual([{ by: 'human:owner' }]))
  await vi.waitFor(() => expect(document.getElementById('code-result').textContent).toContain('merged'))
})

it('once merged and pushed, merge and push are no longer offered and the merge is shown', async () => {
  const done = {
    ...VIEW,
    remotes: [{ name: 'origin', url: '/remote.git' }],
    merged: { into: 'main', commit: 'c'.repeat(40), fastForward: true, at: 'now' },
    pushed: [{ remote: 'origin', branch: 'maop/greeting-abc123', at: 'now' }],
    commands: { ...VIEW.commands, merge: null, push: null },
  }
  vi.stubGlobal('fetch', vi.fn((url) => (url === '/api/prds/t_root/result' ? json(done) : json({ error: 'not found' }, 404))))
  const { resultSlotHtml, refreshResult } = await import('../public/result.js')
  document.getElementById('view').innerHTML = resultSlotHtml('t_root')
  await refreshResult('t_root', true)
  const el = document.getElementById('code-result')
  expect(el.querySelector('[data-result-action="merge"]')).toBeNull()
  expect(el.querySelector('[data-result-action="push"]')).toBeNull()
  expect(el.textContent).toContain('Merged into main at cccccccccccc (fast-forward).')
  expect(el.textContent).toContain('Pushed maop/greeting-abc123 to origin.')
})

it('a PRD that finished with an inline result says it made no code changes', async () => {
  const noCode = { ...VIEW, status: 'no-code', message: 'This PRD finished with an inline result; it made no code changes (see Results above).' }
  vi.stubGlobal('fetch', vi.fn((url) => (url === '/api/prds/t_root/result' ? json(noCode) : json({ error: 'not found' }, 404))))
  const { resultSlotHtml, refreshResult } = await import('../public/result.js')
  document.getElementById('view').innerHTML = resultSlotHtml('t_root')
  await refreshResult('t_root', true)
  const el = document.getElementById('code-result')
  expect(el.textContent).toContain('it made no code changes')
  expect(el.textContent).not.toContain('pending')
  expect(el.querySelector('[data-result-action]')).toBeNull()
})

it('a failed publication shows why and offers Retry publish, posting it only on click', async () => {
  const failed = {
    ...VIEW,
    status: 'verified',
    message: 'Verified, but publishing to /repo failed (attempt 2): disk full.',
    published: null,
    publication: { status: 'failed', attempts: 2, error: 'disk full', nextRetryAt: '2026-11-29T01:00:00.000Z' },
    commands: { ...VIEW.commands, switch: null, diff: null, merge: null, push: null, publish: 'maop result t_root publish' },
  }
  const retried = []
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    if (url === '/api/prds/t_root/result') return json(failed)
    if (url === '/api/prds/t_root/result/publish') {
      retried.push(JSON.parse(String(init.body)))
      return json({ action: { status: 'succeeded', result: { branch: 'maop/greeting-abc123' } }, reused: false, result: VIEW })
    }
    return json({ error: 'not found' }, 404)
  }))
  const { resultSlotHtml, refreshResult } = await import('../public/result.js')
  document.getElementById('view').innerHTML = resultSlotHtml('t_root')
  await refreshResult('t_root', true)
  const el = document.getElementById('code-result')
  expect(el.textContent).toContain('disk full')
  expect(el.textContent).toContain('Attempt 2 failed')
  expect(el.querySelector('[data-result-action="merge"]')).toBeNull()
  expect(retried).toEqual([])
  el.querySelector('[data-result-action="publish"]').click()
  // (an earlier test's module instance also listens on the shared document)
  await vi.waitFor(() => expect(retried[0]).toEqual({ by: 'human:owner' }))
  await vi.waitFor(() => expect(document.getElementById('code-result').querySelector('[data-result-action="publish"]')).toBeNull())
})

it('says where the files are and opens them locally without merging', async () => {
  const opened = []
  const LOCAL = { path: '/projects/app-maop/greeting-abc123', exists: true, branch: 'maop/greeting-abc123', head: 'c'.repeat(40), dirty: 0, behind: false }
  fetch.mockImplementation((url, init) => {
    if (url === '/api/prds/t_root/result') return json(VIEW)
    if (url === '/api/prds/t_root/result/open' || url === '/api/prds/t_root/result/reveal') {
      opened.push([url.split('/').pop(), JSON.parse(String(init.body))])
      return json({ ...LOCAL, created: true, updated: false, note: null, result: { ...VIEW, local: LOCAL } })
    }
    return json({ error: 'not found' }, 404)
  })
  const { resultSlotHtml, refreshResult } = await import('../public/result.js')
  document.getElementById('view').innerHTML = resultSlotHtml('t_root')
  await refreshResult('t_root', true)
  const el = () => document.getElementById('code-result')
  expect(el().textContent).toContain("not on the branch your project folder has checked out")
  el().querySelector('[data-result-action="open"]').click()
  await vi.waitFor(() => expect(el().textContent).toContain('/projects/app-maop/greeting-abc123'))
  expect(el().textContent).toContain('Nothing was merged')
  el().querySelector('[data-result-action="reveal-vscode"]').click()
  await vi.waitFor(() => expect(opened.map(([a]) => a)).toContain('reveal'))
  expect(opened[0]).toEqual(['open', { by: 'human:owner' }])
  expect(opened.find(([a]) => a === 'reveal')[1]).toEqual({ by: 'human:owner', app: 'vscode' })
  expect(opened.some(([a]) => a === 'merge')).toBe(false)
})
