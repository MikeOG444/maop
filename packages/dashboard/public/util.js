// Small shared helpers. Every server-provided string MUST pass through esc()
// before being interpolated into HTML — task titles etc. are untrusted.

const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c])
}

export function shortId(id) {
  const s = String(id ?? '')
  return s.length > 10 ? s.slice(0, 10) : s
}

const UNITS = [
  [31536000, 'y'],
  [2592000, 'mo'],
  [604800, 'w'],
  [86400, 'd'],
  [3600, 'h'],
  [60, 'm'],
]

/** '3m ago' for the past, 'in 3m' for the future (lease expiries). */
export function relTime(iso) {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return '—'
  const diff = Date.now() - t
  const s = Math.round(Math.abs(diff) / 1000)
  if (diff >= 0 && s < 5) return 'just now'
  let txt = `${s}s`
  for (const [sec, label] of UNITS) {
    if (s >= sec) {
      txt = `${Math.floor(s / sec)}${label}`
      break
    }
  }
  return diff < 0 ? `in ${txt}` : `${txt} ago`
}

/** Relative time wrapped in a span whose tooltip shows the full timestamp. */
export function timeSpan(iso, cls = 'muted') {
  return `<span class="${esc(cls)}" title="${esc(iso ?? '')}">${esc(relTime(iso))}</span>`
}

/** Collapsed, escaped pretty-printed JSON. */
export function jsonDetails(value, label = 'data') {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return `<details class="json"><summary>${esc(label)}</summary><pre>${esc(text)}</pre></details>`
}

export function hasData(value) {
  if (value == null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}
