/**
 * Local-only request guard for the HTTP API.
 *
 * Binding to 127.0.0.1 keeps other machines out, but not the owner's own
 * browser: any page they visit can send a no-cors POST (form or text/plain
 * fetch) to http://127.0.0.1:<port>, and a DNS-rebinding page can even read
 * responses. The API can clone repositories, release work to agents, delete
 * history and merge or push, so every /api request must come from this
 * machine's own origin:
 *
 *   - Host must name a loopback address (rebinding pages send their own name).
 *   - Origin, when present, must be a loopback origin (browsers send Origin on
 *     every cross-origin POST, including no-cors and form posts).
 *   - Sec-Fetch-Site, when present, must not be 'cross-site'.
 *   - A state-changing request with a body must be application/json, which a
 *     cross-origin page cannot send without a CORS preflight (never granted).
 *
 * CLI tools and tests (no Origin, loopback Host) are unaffected.
 */
import type { Context, Next } from 'hono'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase()
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1)
  return h.split(':')[0]!
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  // no Host at all only happens for in-process requests (app.request in tests)
  if (hostHeader == null || hostHeader === '') return true
  return LOOPBACK.has(hostnameOf(hostHeader))
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname.toLowerCase())
  } catch {
    return false // includes the opaque origin "null" (sandboxed iframes, file://)
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export async function localOnly(c: Context, next: Next): Promise<Response | void> {
  const refuse = (why: string) => c.json({ error: `refused: ${why}. The MAOP API only accepts requests from its own dashboard or local tools.` }, 403)
  if (!isLoopbackHost(c.req.header('host'))) return refuse('the Host header is not a loopback address')
  const origin = c.req.header('origin')
  if (origin != null && !isLoopbackOrigin(origin)) return refuse(`cross-origin request from ${origin}`)
  if (c.req.header('sec-fetch-site') === 'cross-site') return refuse('cross-site request')
  if (!SAFE_METHODS.has(c.req.method)) {
    const length = Number(c.req.header('content-length') ?? '0')
    const chunked = /chunked/i.test(c.req.header('transfer-encoding') ?? '')
    const rawType = c.req.header('content-type')
    const type = (rawType ?? '').split(';')[0]!.trim().toLowerCase()
    if ((rawType != null || length > 0 || chunked) && type !== 'application/json') return c.json({ error: 'request bodies must be application/json' }, 415)
  }
  await next()
}
