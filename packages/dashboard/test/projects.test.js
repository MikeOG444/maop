// @vitest-environment happy-dom
//
// Projects view, the header project filter, the Add project live preview,
// and the release target shown before a draft is released.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms))

const project = (over = {}) => ({
  id: 'app', name: 'App', path: '/home/me/Projects/app', displayPath: '~/Projects/app', status: 'active', source: 'opened',
  isDefault: false, unfinished: 2, prds: 3, drafts: 1, health: 'ok', healthMessage: null,
  repo: { branch: 'main', head: 'abcdef1234567', short: 'abcdef1', dirtyCount: 0, hasCommits: true, remotes: [] },
  ...over,
})

let listing
let calls
let previewBody

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<select id="projFilter"></select><main id="view"></main><div id="toasts"></div>'
  localStorage.clear()
  localStorage.setItem('maop.name', 'owner')
  calls = []
  listing = {
    projectsFolder: null, projectsFolderDisplay: null, suggestedProjectsFolder: '~/Projects', defaultProject: null, fallbackProject: 'default',
    projects: [
      { ...project({ id: 'default', name: 'default', path: null, displayPath: '', source: 'legacy', health: 'no-repo', repo: null, unfinished: 0, prds: 36, drafts: 0 }) },
      project(),
      project({ id: 'gone', name: 'Gone', health: 'missing', healthMessage: 'Repository not found at ~/x. If it moved, relink the project to its new location.' }),
    ],
  }
  previewBody = { ok: false, mode: 'clone', id: 'app-2', name: 'app', path: '/home/me/Projects/app', pathSource: 'projects-folder', actions: [], warnings: [],
    problems: [{ code: 'path-exists', message: '/home/me/Projects/app already exists and is not empty; nothing will be overwritten', hint: 'use /home/me/Projects/app-2, or choose another destination' }],
    suggestion: { path: '/home/me/Projects/app-2', name: 'app-2' } }
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : null })
    if (url.startsWith('/api/projects/preview')) {
      const b = JSON.parse(init.body)
      if (b.path === '/home/me/Projects/app-2') return json({ ...previewBody, ok: true, path: b.path, problems: [], suggestion: undefined, actions: [`Clone ${b.url} into ${b.path}`] })
      return json(previewBody)
    }
    if (url.startsWith('/api/projects')) return json(url.includes('all=1') ? listing : { ...listing, projects: listing.projects.filter((p) => p.status === 'active') })
    if (url.startsWith('/api/tasks/t_draft/release') && (init?.method ?? 'GET') === 'GET') {
      return json({
        task: { id: 't_draft', title: 'Greeting', state: 'intake', project: 'gone' }, gaps: [], ok: false,
        target: { ok: false, mode: 'repo', base: null, dirtyCount: 0, notice: 'Agents start from the committed base only: uncommitted changes in the repository are not visible to them.', warnings: [],
          project: { id: 'gone', name: 'Gone', status: 'active', path: '/x', displayPath: '~/x' },
          problems: [{ code: 'repo-missing', message: 'the repository folder ~/x no longer exists', hint: 'relink the project to where the repository is now' }] },
        problems: [{ code: 'repo-missing', message: 'the repository folder ~/x no longer exists' }],
      })
    }
    return json({ error: 'not found' }, 404)
  }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.querySelectorAll('dialog').forEach((d) => d.remove())
})

async function load() {
  const mod = await import('../public/projects.js')
  mod.initProjects()
  const view = document.getElementById('view')
  await mod.renderProjectsView(view, () => true)
  return { mod, view }
}

it('first run: explains projects, asks for the Projects folder (suggesting ~/Projects), lists history-only and unhealthy projects', async () => {
  const { view } = await load()
  expect(view.querySelector('.pj-intro').textContent).toMatch(/A project is a Git repository/)
  expect(view.querySelector('#pj-folder-intro').value).toBe('~/Projects')
  const cards = [...view.querySelectorAll('.pj-card')]
  expect(cards).toHaveLength(3)
  expect(cards[0].textContent).toMatch(/No repository — inline deliverables/)
  expect(cards[0].textContent).toMatch(/36 PRDs/)
  expect(cards[1].textContent).toMatch(/main@abcdef1/)
  expect(cards[2].querySelector('.pj-health').textContent).toMatch(/Repository not found/)
  expect(cards[2].querySelector('[data-pj-act="relink"]')).not.toBeNull()
})

it('saving the Projects folder from the first-run prompt sends it with the acting human', async () => {
  const { view } = await load()
  view.querySelector('[data-pj-form="folder-intro"]').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await settle(10)
  const put = calls.find((c) => c.method === 'PUT' && c.url === '/api/settings')
  expect(put.body).toEqual({ projectsFolder: '~/Projects', by: 'human:owner' })
})

it('Add project previews live (debounced), shows the collision with its hint, and one click uses the suggested path', async () => {
  const { view } = await load()
  view.querySelector('[data-pj-act="add-open"]').click()
  await settle()
  const clone = view.querySelector('[data-pj-mode][value="clone"]')
  clone.checked = true
  clone.dispatchEvent(new Event('change', { bubbles: true }))
  const url = view.querySelector('[data-pj-field="url"]')
  url.value = 'https://example.test/acme/app.git'
  url.dispatchEvent(new Event('input', { bubbles: true }))
  url.value = 'https://example.test/acme/app.git ' // a second keystroke inside the debounce window
  url.dispatchEvent(new Event('input', { bubbles: true }))
  await settle(450)
  await settle(50)
  expect(calls.filter((c) => c.url === '/api/projects/preview')).toHaveLength(1)
  const preview = view.querySelector('.pj-preview')
  expect(preview.textContent).toMatch(/nothing will be overwritten/)
  expect(preview.textContent).toMatch(/use \/home\/me\/Projects\/app-2/)
  expect(view.querySelector('[data-pj-form="add"] [type=submit]').disabled).toBe(true)
  view.querySelector('[data-pj-act="use-suggestion"]').click()
  await settle(20)
  expect(view.querySelector('[data-pj-field="path"]').value).toBe('/home/me/Projects/app-2')
  expect(view.querySelector('.pj-preview').textContent).toMatch(/Clone .* into \/home\/me\/Projects\/app-2/)
  expect(view.querySelector('[data-pj-form="add"] [type=submit]').disabled).toBe(false)
})

it('a live refresh repaints the cards but keeps the Add panel and what the owner typed', async () => {
  const { mod, view } = await load()
  view.querySelector('[data-pj-act="add-open"]').click()
  const path = view.querySelector('[data-pj-field="path"]')
  path.focus()
  path.value = '~/code/x'
  path.dispatchEvent(new Event('input', { bubbles: true }))
  listing.projects[1] = project({ unfinished: 5 })
  await mod.renderProjectsView(view, () => true)
  expect(view.querySelector('[data-pj-field="path"]').value).toBe('~/code/x')
  expect(document.activeElement).toBe(view.querySelector('[data-pj-field="path"]'))
  expect(view.querySelectorAll('.pj-card')[1].textContent).toMatch(/5 unfinished/)
})

it('the header filter lists active projects, persists in localStorage as maop.project, and adds ?project= to list reads', async () => {
  const changed = vi.fn()
  const mod = await import('../public/projects.js')
  mod.initProjects({ onFilterChange: changed })
  await settle(5)
  const sel = document.getElementById('projFilter')
  expect([...sel.options].map((o) => o.textContent)).toEqual(['All projects', 'default', 'App', 'Gone'])
  expect(mod.withProject('/api/board')).toBe('/api/board')
  sel.value = 'app'
  sel.dispatchEvent(new Event('change'))
  expect(changed).toHaveBeenCalled()
  expect(localStorage.getItem('maop.project')).toBe('app')
  expect(mod.withProject('/api/board')).toBe('/api/board?project=app')
  expect(mod.withProject('/api/prds?x=1')).toBe('/api/prds?x=1&project=app')
  sel.value = ''
  sel.dispatchEvent(new Event('change'))
  expect(localStorage.getItem('maop.project')).toBeNull()
})

it('a draft’s Release shows the target first and cannot be confirmed when the repository is gone', async () => {
  const projects = await import('../public/projects.js')
  projects.initProjects()
  const np = await import('../public/newprd.js')
  np.initNewPrd()
  document.getElementById('view').innerHTML = np.draftsHtml([{ id: 't_draft', title: 'Greeting', state: 'intake', project: 'gone' }])
  document.querySelector('[data-prd-act="release"]').click()
  await settle(10)
  const dlg = document.querySelector('dialog')
  expect(dlg.textContent).toMatch(/Where this work will land/)
  expect(dlg.textContent).toMatch(/~\/x/)
  expect(dlg.textContent).toMatch(/uncommitted changes in the repository are not visible/)
  expect(dlg.textContent).toMatch(/no longer exists/)
  expect(dlg.textContent).toMatch(/relink/)
  expect(dlg.querySelector('[type=submit]').disabled).toBe(true)
  expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/release'))).toBe(false)
})

it('the release target block names project, repository, base branch and base commit', async () => {
  const np = await import('../public/newprd.js')
  const html = np.targetBlockHtml({
    ok: true, mode: 'repo', dirtyCount: 1, notice: 'Agents start from the committed base only.', warnings: ['1 uncommitted change(s) will not be visible to agents.'], problems: [],
    project: { id: 'app', name: 'App', status: 'active', path: '/p', displayPath: '~/p' },
    base: { branch: 'main', commit: 'abcdef1234567', short: 'abcdef1' },
  })
  const el = document.createElement('div')
  el.innerHTML = html
  const text = el.textContent.replace(/\s+/g, ' ')
  expect(text).toMatch(/Project\s*App \(app\)/)
  expect(text).toMatch(/Repository\s*~\/p/)
  expect(text).toMatch(/Base branch\s*main/)
  expect(text).toMatch(/Base commit\s*abcdef1/)
  expect(text).toMatch(/1 uncommitted change/)
})

it('New PRD: paste Markdown, the default project is selected, the target shows, and Release waits for a complete handoff', async () => {
  listing.defaultProject = 'app'
  listing.projects[1] = project({ isDefault: true })
  const base = fetch.getMockImplementation()
  fetch.mockImplementation((url, init) => {
    if (url === '/api/intake/preview') {
      const b = JSON.parse(init.body)
      calls.push({ url, method: 'POST', body: b })
      const gaps = b.outcome ? [] : [{ field: 'outcome', message: 'no outcome: what done means is not recorded' }]
      return json({
        draft: { title: 'Greeting', criteria: [{ id: 'PRD-1', text: 'hi' }], scope: 'x', deliverable: '', gaps, project: b.project },
        target: { ok: true, mode: 'repo', dirtyCount: 0, notice: 'Agents start from the committed base only: uncommitted changes in the repository are not visible to them.', warnings: [], problems: [],
          project: { id: 'app', name: 'App', status: 'active', path: '/p', displayPath: '~/Projects/app' }, base: { branch: 'main', commit: 'abcdef1234567', short: 'abcdef1' } },
      })
    }
    return base(url, init)
  })
  const projects = await import('../public/projects.js')
  projects.initProjects()
  await settle(5)
  const np = await import('../public/newprd.js')
  const dlg = await np.openNewPrd()
  expect(dlg.querySelector('#np-project').value).toBe('app')
  const md = dlg.querySelector('#np-md')
  md.value = '# Greeting\n\n## Acceptance criteria\n\n- hi\n'
  md.dispatchEvent(new Event('input', { bubbles: true }))
  await settle(450)
  expect(dlg.textContent).toMatch(/Where this work will land/)
  expect(dlg.textContent).toMatch(/abcdef1/)
  expect(dlg.textContent).toMatch(/no outcome/)
  expect(dlg.querySelector('[data-np-submit=release]').disabled).toBe(true)
  expect(dlg.querySelector('[data-np-submit=draft]').disabled).toBe(false)
  const outcome = dlg.querySelector('#np-outcome')
  outcome.value = 'a greeting exists'
  outcome.dispatchEvent(new Event('input', { bubbles: true }))
  await settle(450)
  expect(dlg.querySelector('[data-np-submit=release]').disabled).toBe(false)
  expect(calls.filter((c) => c.url === '/api/intake/preview').at(-1).body).toMatchObject({ project: 'app', outcome: 'a greeting exists', owner: 'owner' })
})
