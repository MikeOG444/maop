// Fetch wrapper + error toasts. Toast bodies are set via textContent, so
// server-provided error text cannot inject markup.

const TOAST_MS = 4500

export function toast(message, kind = 'error') {
  const host = document.getElementById('toasts')
  if (!host) return
  const el = document.createElement('div')
  el.className = `toast ${kind === 'ok' ? 'ok' : ''}`
  el.textContent = message
  host.appendChild(el)
  setTimeout(() => el.remove(), TOAST_MS)
}

/**
 * api('/api/tasks')                       → GET, parsed JSON
 * api('/api/tasks/x/cancel', { body })    → POST JSON body
 * api('/api/tasks/x', { silent: true })   → no error toast; caller handles it
 * Throws on network failure or non-2xx (after showing a toast unless silent).
 * Thrown HTTP errors carry the response status as `err.status`.
 */
export async function api(path, opts = {}) {
  const init = { method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'), headers: {} }
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(opts.body)
  }
  let res
  try {
    res = await fetch(path, init)
  } catch (err) {
    if (!opts.silent) toast(`Network error: ${init.method} ${path}`)
    throw err
  }
  if (!res.ok) {
    let detail = ''
    try {
      detail = (await res.text()).slice(0, 180)
    } catch {
      /* body unreadable — status alone is enough */
    }
    if (!opts.silent) toast(`${init.method} ${path} → ${res.status}${detail ? `: ${detail}` : ''}`)
    const err = new Error(`${res.status} ${init.method} ${path}`)
    err.status = res.status
    throw err
  }
  return res.json()
}
