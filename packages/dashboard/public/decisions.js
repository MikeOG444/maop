// Decision inbox. The one place human action is routinely required, so it
// must never lose what the owner is typing:
//  - each unsent note is a draft tied to its decision id (memory + session
//    storage), so a live refresh, a navigation or a reload keeps it;
//  - the pending list is reconciled by decision id: a refresh caused by an
//    unrelated event leaves an unchanged card (and the focused field in it)
//    in place instead of re-creating it;
//  - a failed submission keeps the note and says why, so the owner can retry;
//  - a successful one shows the recorded decision and note.

import { api, toast } from './api.js'
import { esc, hasData, jsonDetails, timeSpan } from './util.js'
import { identity } from './ui.js'

const DRAFTS_KEY = 'maop.decisionDrafts'
const drafts = new Map() // decision id → unsent note
const inflight = new Set() // decision ids being submitted
const errors = new Map() // decision id → why the last submission failed
const recorded = [] // decisions resolved in this session, newest first
let hooks = { onResolved: () => {}, taskHref: (id) => `#board?task=${encodeURIComponent(id)}` }
let focusTarget = null // decision id to bring into view once (deep link)

function loadDrafts() {
  try {
    const raw = sessionStorage.getItem(DRAFTS_KEY)
    if (!raw) return
    for (const [id, text] of Object.entries(JSON.parse(raw))) if (typeof text === 'string' && text) drafts.set(id, text)
  } catch {
    /* no storage: drafts still live in memory */
  }
}

function saveDrafts() {
  try {
    sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(drafts)))
  } catch {
    /* no storage: drafts still live in memory */
  }
}

export function draftFor(id) {
  return drafts.get(id) ?? ''
}

/** Bring one decision into view and focus its note on the next render (from #decisions/<id>). */
export function focusDecision(id) {
  focusTarget = id
}

// The parts of a decision a card shows. Unchanged signature = keep the card.
function signature(d, ctx) {
  return JSON.stringify([d.title, d.description, d.kind, d.requestedBy, d.taskId, d.payloadHash, d.createdAt, ctx?.task?.title, ctx?.prd?.title])
}

function cardHtml(d, ctx) {
  const where = [
    ctx?.prd ? `PRD <a href="#prd/${encodeURIComponent(ctx.prd.id)}">${esc(ctx.prd.title)}</a>` : '',
    ctx?.task ? `task <a href="${esc(hooks.taskHref(ctx.task.id))}">${esc(ctx.task.title)}</a>` : '',
  ].filter(Boolean).join(' · ')
  const id = esc(d.id)
  return `
    <div class="dec-head">
      <span class="dec-title" id="dec-title-${id}">${esc(d.title)}</span>
      <span class="tag g-attention">${d.kind === 'external_action' ? 'external action' : 'decision'}</span>
    </div>
    ${d.description ? `<div class="dec-desc">${esc(d.description)}</div>` : ''}
    <div class="dec-meta">
      ${where ? `<span>${where}</span>` : ''}
      <span>requested by ${esc(d.requestedBy)}</span>
      ${timeSpan(d.createdAt)}
    </div>
    ${hasData(d.payload) ? jsonDetails(d.payload, 'payload') : ''}
    <label class="dec-note-label" for="note-${id}">Note <span class="muted">(optional, recorded with your decision)</span></label>
    <textarea id="note-${id}" rows="2" data-note="${id}" data-fkey="note:${id}" aria-describedby="dec-title-${id}"></textarea>
    <div class="dec-error" role="alert" data-dec-error></div>
    <div class="dec-actions">
      <button class="approve" data-resolve="approved" data-id="${id}" data-fkey="approve:${id}">Approve</button>
      <button class="danger" data-resolve="denied" data-id="${id}" data-fkey="deny:${id}">Deny</button>
      <span class="muted dec-busy" data-dec-busy></span>
    </div>`
}

/** Bring a card's live parts (busy, error, draft) in line with memory without replacing it. */
function syncCard(card) {
  const id = card.dataset.decision
  const busy = inflight.has(id)
  for (const b of card.querySelectorAll('[data-resolve]')) b.disabled = busy
  card.querySelector('[data-dec-busy]').textContent = busy ? 'Recording…' : ''
  const err = errors.get(id)
  const errEl = card.querySelector('[data-dec-error]')
  errEl.textContent = err ? `Not recorded: ${err}. Your note is kept — try again.` : ''
  errEl.classList.toggle('hidden', !err)
  const note = card.querySelector('[data-note]')
  // never overwrite the field the owner is typing in
  if (note && document.activeElement !== note && note.value !== draftFor(id)) note.value = draftFor(id)
}

function makeCard(d, ctx) {
  const card = document.createElement('article')
  card.className = 'dec-card'
  card.dataset.decision = d.id
  card.dataset.sig = signature(d, ctx)
  card.innerHTML = cardHtml(d, ctx)
  card.querySelector('[data-note]').value = draftFor(d.id)
  return card
}

function resolvedRow(d) {
  const verdict = d.status === 'approved' ? `<span class="pill pass">approved</span>` : `<span class="pill fail">denied</span>`
  return `
  <div class="dec-resolved">
    <div class="rec-head">
      ${verdict}
      <b>${esc(d.title)}</b>
      <span class="muted" style="font-size:12px">by ${esc(d.decidedBy ?? '?')}</span>
      ${timeSpan(d.decidedAt ?? d.createdAt, 'muted ev-time')}
    </div>
    ${d.note ? `<div class="dec-recorded-note">note: ${esc(d.note)}</div>` : ''}
    ${d.taskId ? `<div style="font-size:12px"><a href="${esc(hooks.taskHref(d.taskId))}">open the task</a></div>` : ''}
  </div>`
}

function skeleton() {
  return `
  <div class="dec-view">
    <div class="dec-recent" data-dec-recent aria-live="polite"></div>
    <h2 class="view-h">Pending decisions</h2>
    <div class="dec-list" data-dec-pending></div>
    <div class="empty hidden" data-dec-empty>No pending decisions — the system is running itself.</div>
    <div data-dec-resolved></div>
  </div>`
}

/**
 * Render (or reconcile) the inbox into $view. isCurrent() is checked after
 * each fetch so a slow response never overwrites a newer view.
 */
export async function renderDecisions($view, isCurrent = () => true) {
  const [pending, approved, denied, attention] = await Promise.all([
    api('/api/decisions?status=pending'),
    api('/api/decisions?status=approved'),
    api('/api/decisions?status=denied'),
    api('/api/attention', { silent: true }).catch(() => []),
  ])
  if (!isCurrent()) return
  const ctxById = new Map(attention.filter((a) => a.kind === 'decision').map((a) => [a.id, a]))

  if (!$view.querySelector('.dec-view')) $view.innerHTML = skeleton()
  const list = $view.querySelector('[data-dec-pending]')
  const existing = new Map([...list.querySelectorAll('.dec-card')].map((c) => [c.dataset.decision, c]))
  const wanted = []
  for (const d of pending) {
    const ctx = ctxById.get(d.id)
    let card = existing.get(d.id)
    if (!card || card.dataset.sig !== signature(d, ctx)) {
      const fresh = makeCard(d, ctx)
      if (card) {
        // the decision itself changed: keep what the owner typed and where they were
        const note = card.querySelector('[data-note]')
        const hadFocus = note && document.activeElement === note
        const sel = hadFocus ? [note.selectionStart, note.selectionEnd] : null
        card.replaceWith(fresh)
        if (hadFocus) {
          const n = fresh.querySelector('[data-note]')
          n.focus({ preventScroll: true })
          n.setSelectionRange(sel[0], sel[1])
        }
      }
      card = fresh
    }
    existing.delete(d.id)
    wanted.push(card)
  }
  // drafts for decisions no longer pending (resolved while this page was closed, too) go
  const pendingIds = new Set(pending.map((d) => d.id))
  for (const id of [...drafts.keys()]) {
    if (!pendingIds.has(id) && !inflight.has(id)) drafts.delete(id)
  }
  // resolved elsewhere (another tab, the CLI): the card goes; so does its draft
  for (const [id, card] of existing) {
    if (inflight.has(id)) {
      wanted.push(card)
      continue
    }
    card.remove()
    drafts.delete(id)
    errors.delete(id)
  }
  saveDrafts()
  // order without moving cards already in place (moving a node blurs it)
  wanted.forEach((card, i) => {
    if (list.children[i] !== card) list.insertBefore(card, list.children[i] ?? null)
  })
  wanted.forEach(syncCard)
  $view.querySelector('[data-dec-empty]').classList.toggle('hidden', wanted.length > 0)

  const recent = $view.querySelector('[data-dec-recent]')
  // rewritten only when something new was recorded, so focus placed there survives refreshes
  if (recent.dataset.n !== String(recorded.length)) {
    recent.dataset.n = String(recorded.length)
    recent.innerHTML = recorded.length
      ? `<div class="rec dec-just" tabindex="-1"><b>Recorded</b>${recorded.slice(0, 3).map(resolvedRow).join('')}</div>`
      : ''
  }

  const resolved = [...approved, ...denied].sort(
    (a, b) => String(b.decidedAt ?? b.createdAt).localeCompare(String(a.decidedAt ?? a.createdAt)),
  )
  const host = $view.querySelector('[data-dec-resolved]')
  const wasOpen = host.querySelector('details')?.open ?? false
  host.innerHTML = resolved.length
    ? `<details class="resolved-sec"${wasOpen ? ' open' : ''}><summary>Resolved decisions (${resolved.length})</summary>${resolved.map(resolvedRow).join('')}</details>`
    : ''

  if (focusTarget) {
    const card = list.querySelector(`[data-decision="${CSS.escape(focusTarget)}"]`)
    focusTarget = null
    if (card) {
      card.classList.add('dec-target')
      card.scrollIntoView?.({ block: 'center' })
      card.querySelector('[data-note]')?.focus({ preventScroll: true })
    }
  }
}

export async function resolveDecision(id, status, root = document) {
  if (inflight.has(id)) return
  const by = await identity()
  if (!by) return
  const card = () => root.querySelector(`.dec-card[data-decision="${CSS.escape(id)}"]`)
  // read the field at submit time: the draft map and the field agree, but the field is the truth
  const field = card()?.querySelector('[data-note]')
  if (field) drafts.set(id, field.value)
  const note = (drafts.get(id) ?? '').trim()
  inflight.add(id)
  errors.delete(id)
  if (card()) syncCard(card())
  try {
    const decision = await api(`/api/decisions/${encodeURIComponent(id)}/resolve`, {
      body: { status, by, note: note || undefined },
      silent: true,
    })
    drafts.delete(id)
    saveDrafts()
    recorded.unshift(decision)
    inflight.delete(id)
    const host = card()?.closest('.dec-view')
    card()?.remove()
    // show what was recorded right away and keep the keyboard user in place
    const recent = host?.querySelector('[data-dec-recent]')
    if (recent) {
      recent.dataset.n = String(recorded.length)
      recent.innerHTML = `<div class="rec dec-just" tabindex="-1"><b>Recorded</b>${recorded.slice(0, 3).map(resolvedRow).join('')}</div>`
      recent.firstElementChild.focus({ preventScroll: true })
    }
    toast(`Decision ${status}: ${decision.title}`, 'ok')
    hooks.onResolved(decision)
  } catch (err) {
    inflight.delete(id)
    errors.set(id, err?.status === 409
      ? 'it was already resolved elsewhere'
      : err?.status
        ? `the server answered ${err.status}${err.detail ? ` (${err.detail})` : ''}`
        : 'the server could not be reached')
    if (card()) syncCard(card())
  }
}

/** Wire input and click handling once, on the document. */
export function initDecisions(opts = {}) {
  hooks = { ...hooks, ...opts }
  loadDrafts()
  document.addEventListener('input', (e) => {
    const el = e.target.closest?.('[data-note]')
    if (!el) return
    const id = el.dataset.note
    if (el.value) drafts.set(id, el.value)
    else drafts.delete(id)
    saveDrafts()
  })
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-resolve]')
    if (!btn) return
    resolveDecision(btn.dataset.id, btn.dataset.resolve).catch(() => {})
  })
}

// exported for tests
export const _internal = { drafts, inflight, errors, recorded }
