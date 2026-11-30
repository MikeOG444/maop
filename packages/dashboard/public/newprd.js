// New PRD and Release: bring a PRD in from the dashboard (paste Markdown or
// choose a .md file), pick the project, see exactly where released work will
// land — project, repository, base branch, base commit, and that uncommitted
// changes are invisible to agents — then Save draft or Release. A draft's
// Release shows the same target first and pins the base at that moment.
//
// Fed by /api/intake/preview, /api/intake, /api/tasks/:id/release (server
// api.projects.ts → @maop/core intake.ts, the same rules as `maop intake`).

import { toast } from './api.js'
import { esc, shortId } from './util.js'
import { identity, stateTag } from './ui.js'
import { cachedSettings, confirmDialog, currentProject, knownProjects, loadProjects, problemsHtml, send } from './projects.js'

const PREVIEW_DEBOUNCE_MS = 350

let hooks = { onChanged: () => {} }

export function initNewPrd(opts = {}) {
  hooks = { ...hooks, ...opts }
  if (globalThis.__maopNewPrdListener) document.removeEventListener('click', globalThis.__maopNewPrdListener)
  globalThis.__maopNewPrdListener = (e) => {
    const el = e.target.closest('[data-prd-act]')
    if (!el) return
    if (el.dataset.prdAct === 'new') openNewPrd().catch(() => {})
    if (el.dataset.prdAct === 'release') openRelease(el.dataset.id).catch(() => {})
  }
  document.addEventListener('click', globalThis.__maopNewPrdListener)
}

// ---------------------------------------------------------------------------
// The release target block (shared by New PRD and draft Release)
// ---------------------------------------------------------------------------

export function targetBlockHtml(target) {
  if (!target) return ''
  const p = target.project
  const rows = []
  if (p) {
    rows.push(['Project', `${esc(p.name)}${p.name !== p.id ? ` <span class="muted mono">(${esc(p.id)})</span>` : ''}${p.status === 'archived' ? ' <span class="pill skipped">archived</span>' : ''}`])
    rows.push(['Repository', target.mode === 'inline' ? '<span class="muted">No repository — inline deliverables</span>' : `<span class="mono">${esc(p.displayPath)}</span>`])
    if (target.base) {
      rows.push(['Base branch', `<span class="mono">${esc(target.base.branch ?? '(detached HEAD)')}</span>`])
      rows.push(['Base commit', `<span class="mono" title="${esc(target.base.commit)}">${esc(target.base.short)}</span>`])
    }
  }
  return `
  <section class="target ${target.ok ? 'ok' : 'failed'}" aria-labelledby="target-h">
    <h3 id="target-h">Where this work will land</h3>
    ${rows.length ? `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}
    ${target.notice ? `<p class="target-notice">${esc(target.notice)}</p>` : ''}
    ${target.warnings?.length ? `<ul class="pj-warnings">${target.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
    ${problemsHtml(target.problems)}
  </section>`
}

function gapsHtml(gaps) {
  if (!gaps?.length) return ''
  return `<div class="np-gaps"><b>Before it can be released:</b><ul>${gaps.map((g) => `<li>${esc(g.message)}</li>`).join('')}</ul><div class="muted">You can save it as a draft now and finish it later.</div></div>`
}

// ---------------------------------------------------------------------------
// PRD list additions (prd.js renders these)
// ---------------------------------------------------------------------------

export function newPrdBarHtml() {
  return `<div class="np-bar"><button type="button" class="primary" data-prd-act="new" data-fkey="prd-new">New PRD</button></div>`
}

/** Drafts (parked in intake) with a Release action each. */
export function draftsHtml(prds) {
  const drafts = (prds ?? []).filter((p) => p.state === 'intake')
  if (!drafts.length) return ''
  return `
  <section class="np-drafts" aria-labelledby="np-drafts-h">
    <h2 class="view-h" id="np-drafts-h">Drafts</h2>
    <ul class="np-draft-list">${drafts.map((d) => `
      <li class="np-draft">
        <a href="#prd/${encodeURIComponent(d.id)}">${esc(d.title)}</a>
        <span class="muted mono">${esc(shortId(d.id))}</span>
        <span class="chip">${esc(d.project)}</span>
        ${stateTag(d.state)}
        <button type="button" class="sm" data-prd-act="release" data-id="${esc(d.id)}" data-fkey="release:${esc(d.id)}">Release…</button>
      </li>`).join('')}
    </ul>
  </section>`
}

// ---------------------------------------------------------------------------
// New PRD dialog
// ---------------------------------------------------------------------------

function ownerName() {
  try {
    return localStorage.getItem('maop.name') ?? ''
  } catch {
    return ''
  }
}

export async function openNewPrd() {
  let projects = knownProjects()
  if (!projects.length) {
    try {
      await loadProjects()
    } catch {
      /* the picker shows only the configured project */
    }
    projects = knownProjects()
  }
  const s = cachedSettings()
  const selected = currentProject() || s?.defaultProject || s?.fallbackProject || projects[0]?.id || ''

  const dlg = document.createElement('dialog')
  dlg.className = 'ask newprd'
  dlg.setAttribute('aria-labelledby', 'np-title')
  dlg.innerHTML = `
    <form data-np-form>
      <h2 id="np-title">New PRD</h2>
      <div class="np-grid">
        <div class="np-doc">
          <label for="np-md">PRD (Markdown)</label>
          <textarea id="np-md" name="markdown" rows="14" spellcheck="true" placeholder="# Title&#10;&#10;## Scope&#10;…&#10;&#10;## Acceptance criteria&#10;- …"></textarea>
          <label class="np-file">Or choose a file <input type="file" name="file" accept=".md,.markdown,text/markdown,text/plain"></label>
        </div>
        <div class="np-meta">
          <label for="np-project">Project</label>
          <select id="np-project" name="project">${projects.map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}${p.isDefault ? ' (default)' : ''}</option>`).join('')}</select>
          <label for="np-title-in">Title <span class="muted">(default: the first # heading)</span></label>
          <input type="text" id="np-title-in" name="prdTitle" autocomplete="off">
          <label for="np-outcome">Outcome — what done means</label>
          <textarea id="np-outcome" name="outcome" rows="3"></textarea>
          <label for="np-owner">Owner <span class="muted">(accountable for accepting it)</span></label>
          <input type="text" id="np-owner" name="owner" value="${esc(ownerName())}" autocomplete="name">
        </div>
      </div>
      <div class="np-preview" aria-live="polite"><div class="muted">Paste or choose a PRD to see what will be recorded and where it will land.</div></div>
      <div class="ask-actions">
        <button type="button" data-np-cancel>Cancel</button>
        <button type="submit" value="draft" data-np-submit="draft" disabled>Save draft</button>
        <button type="submit" value="release" class="primary" data-np-submit="release" disabled>Release</button>
      </div>
    </form>`
  document.body.appendChild(dlg)
  const opener = document.activeElement
  const form = dlg.querySelector('form')
  const $preview = dlg.querySelector('.np-preview')
  let fileName = 'prd.md'
  let seq = 0
  let timer = null
  let last = null
  let busy = false

  const close = () => {
    clearTimeout(timer)
    dlg.close?.()
    dlg.remove()
    if (opener && document.contains(opener)) opener.focus?.({ preventScroll: true })
  }
  const values = () => ({
    markdown: form.markdown.value,
    fileName,
    project: form.project.value || undefined,
    title: form.prdTitle.value.trim() || undefined,
    outcome: form.outcome.value.trim(),
    owner: form.owner.value.trim(),
  })
  const setButtons = () => {
    const hasDoc = form.markdown.value.trim() !== ''
    const blocked = last?.target?.problems?.some((p) => p.code === 'archived' || p.code === 'unknown-project')
    dlg.querySelector('[data-np-submit=draft]').disabled = busy || !hasDoc || !!blocked
    dlg.querySelector('[data-np-submit=release]').disabled = busy || !hasDoc || !last || last.draft.gaps.length > 0 || !last.target.ok
  }
  const paint = (extra = '') => {
    if (!last) {
      $preview.innerHTML = extra || `<div class="muted">Paste or choose a PRD to see what will be recorded and where it will land.</div>`
      return setButtons()
    }
    const d = last.draft
    $preview.innerHTML = `
      ${extra}
      <div class="np-summary"><b>${esc(d.title)}</b> · ${d.criteria.length} acceptance criteri${d.criteria.length === 1 ? 'on' : 'a'}${d.scope ? ' · scope recorded' : ''}${d.deliverable ? ' · deliverable recorded' : ''}</div>
      ${gapsHtml(d.gaps)}
      ${targetBlockHtml(last.target)}`
    setButtons()
  }
  const preview = async () => {
    const mine = ++seq
    if (!form.markdown.value.trim()) {
      last = null
      return paint()
    }
    const r = await send('POST', '/api/intake/preview', values())
    if (mine !== seq) return
    if (r.status !== 200) {
      last = null
      return paint(problemsHtml(r.body.problems ?? [{ message: r.body.error ?? 'Preview failed' }]))
    }
    last = r.body
    paint()
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => preview().catch(() => {}), PREVIEW_DEBOUNCE_MS)
  }

  form.addEventListener('input', (e) => {
    if (e.target.name !== 'file') schedule()
  })
  form.project.addEventListener('change', schedule)
  form.file.addEventListener('change', async () => {
    const f = form.file.files?.[0]
    if (!f) return
    fileName = f.name
    form.markdown.value = await f.text()
    schedule()
  })
  dlg.querySelector('[data-np-cancel]').addEventListener('click', close)
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault()
    close()
  })
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    e.stopPropagation()
    const release = (e.submitter?.value ?? 'draft') === 'release'
    const by = await identity()
    if (!by) return
    busy = true
    setButtons()
    const r = await send('POST', '/api/intake', { ...values(), release, by })
    busy = false
    if (r.status === 201) {
      const t = r.body.task
      toast(r.body.released ? `Released “${t.title}” for planning` : `Saved “${t.title}” as a draft`, 'ok')
      close()
      hooks.onChanged()
      location.hash = `#prd/${encodeURIComponent(t.id)}`
      return
    }
    paint(`<div class="np-error">${problemsHtml(r.body.problems ?? [{ message: r.body.error ?? 'Could not save it' }])}</div>`)
  })

  if (typeof dlg.showModal === 'function') dlg.showModal()
  else dlg.setAttribute('open', '')
  form.markdown.focus()
  return dlg
}

// ---------------------------------------------------------------------------
// Release a draft
// ---------------------------------------------------------------------------

export async function openRelease(id) {
  const r = await send('GET', `/api/tasks/${encodeURIComponent(id)}/release`)
  if (r.status !== 200) {
    toast(r.body.error ?? 'Could not load the draft')
    return
  }
  const { task, target, gaps, problems, ok } = r.body
  const other = problems.filter((p) => p.code === 'not-a-draft' || p.code === 'not-a-root')
  const confirmed = await confirmDialog({
    title: `Release “${task.title}”?`,
    body: `${targetBlockHtml(target)}${gapsHtml(gaps)}${problemsHtml(other)}
      <p class="muted">Releasing queues it for planning. The base is pinned now: later commits to the repository are not part of this work.</p>`,
    okLabel: 'Release',
    okDisabled: !ok,
  })
  if (!confirmed) return
  const by = await identity()
  if (!by) return
  const res = await send('POST', `/api/tasks/${encodeURIComponent(id)}/release`, { by })
  if (res.status !== 200) {
    toast(res.body.error ?? 'Release failed')
    return
  }
  const base = res.body.target?.base
  toast(`Released “${task.title}”${base ? ` from ${base.branch ?? 'detached HEAD'}@${base.short}` : ''}`, 'ok')
  hooks.onChanged()
}
