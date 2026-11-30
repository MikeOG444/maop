// @vitest-environment happy-dom
//
// Regression: a decision note being typed must survive live refreshes caused
// by unrelated events, and a failed submission must keep it for a retry.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const decision = (id, title) => ({
  id, title, description: '', kind: 'decision', requestedBy: 'agent:w', taskId: null, payload: null, payloadHash: id,
  status: 'pending', createdAt: '2026-11-29T00:00:00.000Z',
})

let pending
let resolved
let resolveResponse
let resolveBodies

const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = '<main id="view"></main><div id="toasts"></div>'
  localStorage.setItem('maop.name', 'owner')
  sessionStorage.clear()
  pending = [decision('dec_a', 'Store video in the EU?')]
  resolved = []
  resolveBodies = []
  resolveResponse = () => json({ error: 'boom' }, 500)
  vi.stubGlobal('fetch', vi.fn((url, init) => {
    if (url.startsWith('/api/decisions?status=pending')) return json(pending)
    if (url.startsWith('/api/decisions?status=approved')) return json(resolved.filter((d) => d.status === 'approved'))
    if (url.startsWith('/api/decisions?status=denied')) return json([])
    if (url === '/api/attention') return json([])
    if (url.endsWith('/resolve')) {
      resolveBodies.push(JSON.parse(String(init && init.body)))
      return resolveResponse()
    }
    return json({ error: 'not found' }, 404)
  }))
})
afterEach(() => vi.unstubAllGlobals())

async function load() {
  const mod = await import('../public/decisions.js')
  mod.initDecisions()
  const view = document.getElementById('view')
  await mod.renderDecisions(view)
  return { mod, view }
}

const typeInto = (el, text) => {
  el.focus()
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const settle = () => new Promise((r) => setTimeout(r, 0))

it('keeps the note, the field and its focus when an unrelated event refreshes the inbox', async () => {
  const { mod, view } = await load()
  const note = view.querySelector('[data-note="dec_a"]')
  typeInto(note, 'Approve for European clubs')
  note.setSelectionRange(7, 7)

  // an unrelated live event: a new decision arrives and the inbox refreshes twice
  pending = [...pending, decision('dec_b', 'Unrelated')]
  await mod.renderDecisions(view)
  await mod.renderDecisions(view)

  const after = view.querySelector('[data-note="dec_a"]')
  expect(after).toBe(note) // the card was not re-created
  expect(after.value).toBe('Approve for European clubs')
  expect(document.activeElement).toBe(after)
  expect(after.selectionStart).toBe(7)
  expect(view.querySelectorAll('.dec-card')).toHaveLength(2)
})

it('keeps the note after a failed submission, says why, and records it on retry', async () => {
  let resolvedCalls = 0
  const { mod, view } = await import('../public/decisions.js').then(async (mod) => {
    mod.initDecisions({ onResolved: () => { resolvedCalls += 1 } })
    const v = document.getElementById('view')
    await mod.renderDecisions(v)
    return { mod, view: v }
  })
  typeInto(view.querySelector('[data-note="dec_a"]'), 'EU only')

  await mod.resolveDecision('dec_a', 'approved')
  await settle()
  let card = view.querySelector('.dec-card[data-decision="dec_a"]')
  expect(card.querySelector('[data-note]').value).toBe('EU only')
  expect(card.querySelector('[data-dec-error]').textContent).toContain('Your note is kept')
  expect(card.querySelector('[data-resolve="approved"]').disabled).toBe(false)
  expect(resolvedCalls).toBe(0)

  // a refresh between the failure and the retry still keeps it
  await mod.renderDecisions(view)
  card = view.querySelector('.dec-card[data-decision="dec_a"]')
  expect(card.querySelector('[data-note]').value).toBe('EU only')

  const recorded = { ...pending[0], status: 'approved', decidedBy: 'human:owner', decidedAt: '2026-11-29T00:01:00.000Z', note: 'EU only' }
  resolveResponse = () => json(recorded)
  await mod.resolveDecision('dec_a', 'approved')
  await settle()
  expect(resolveBodies.at(-1)).toEqual({ status: 'approved', by: 'human:owner', note: 'EU only' })
  expect(resolvedCalls).toBe(1)
  expect(view.querySelector('.dec-card[data-decision="dec_a"]')).toBeNull()
  expect(view.querySelector('[data-dec-recent]').textContent).toContain('note: EU only')

  pending = []
  resolved = [recorded]
  await mod.renderDecisions(view)
  expect(view.querySelector('[data-dec-empty]').classList.contains('hidden')).toBe(false)
  expect(mod.draftFor('dec_a')).toBe('')
})

it('keeps an unsent note across a reload of the page (session draft)', async () => {
  const first = await load()
  typeInto(first.view.querySelector('[data-note="dec_a"]'), 'half-written')
  vi.resetModules()
  document.getElementById('view').innerHTML = ''
  const second = await load()
  expect(second.view.querySelector('[data-note="dec_a"]').value).toBe('half-written')
})

it('drops drafts for decisions resolved while the page was closed', async () => {
  sessionStorage.setItem('maop.decisionDrafts', JSON.stringify({ dec_gone: 'stale', dec_a: 'kept' }))
  const { mod, view } = await load()
  expect(mod.draftFor('dec_gone')).toBe('')
  expect(view.querySelector('[data-note="dec_a"]').value).toBe('kept')
  expect(JSON.parse(sessionStorage.getItem('maop.decisionDrafts'))).toEqual({ dec_a: 'kept' })
})
