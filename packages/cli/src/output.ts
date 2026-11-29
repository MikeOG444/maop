import type { EventRecord } from '@maop/core'

const tty = process.stdout.isTTY === true

export function bold(s: string): string {
  return tty ? `\u001b[1m${s}\u001b[22m` : s
}

export function dim(s: string): string {
  return tty ? `\u001b[2m${s}\u001b[22m` : s
}

export function truncate(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ')
  return flat.length <= max ? flat : flat.slice(0, Math.max(0, max - 1)) + '…'
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, c) => Math.max(h.length, ...rows.map((r) => (r[c] ?? '').length)))
  const line = (cells: string[], decorate?: (s: string) => string): string =>
    cells
      .map((cell, c) => {
        const padded = (cell ?? '').padEnd(widths[c] ?? 0)
        return decorate ? decorate(padded) : padded
      })
      .join('  ')
      .trimEnd()
  const out = [line(headers.map((h) => h.toUpperCase()), dim)]
  for (const r of rows) out.push(line(r))
  return out.join('\n')
}

/** Human age of an ISO timestamp, e.g. "42s", "3m", "5h", "2d". */
export function age(iso: string, now = Date.now()): string {
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return '-'
  const s = Math.max(0, Math.floor((now - parsed) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

export function hhmmss(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '--:--:--' : d.toTimeString().slice(0, 8)
}

export function shortId(id: string, n = 12): string {
  return id.length <= n ? id : id.slice(0, n)
}

/** Aligned "Label:   value" line for detail views. */
export function field(label: string, value: string): string {
  return `  ${dim((label + ':').padEnd(15))}${value}`
}

/** Render event data as a compact "k=v k=v" string. */
export function compactData(data: Record<string, unknown>, max = 90): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined) continue
    if (Array.isArray(v)) parts.push(`${k}=${v.join(',')}`)
    else if (typeof v === 'string') parts.push(`${k}=${v}`)
    else parts.push(`${k}=${JSON.stringify(v)}`)
  }
  return truncate(parts.join(' '), max)
}

export function renderEvent(e: EventRecord, label?: (taskId: string | null) => string): string {
  const task = label ? label(e.taskId) : e.taskId ? shortId(e.taskId) : '-'
  const line = `${dim(hhmmss(e.createdAt))}  ${e.type.padEnd(24)} ${task.padEnd(13)} ${e.actor.padEnd(18)} ${dim(
    compactData(e.data)
  )}`
  return line.trimEnd()
}

/** Resolves when the process receives SIGINT or SIGTERM. */
export function waitForShutdown(): Promise<string> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'))
    process.once('SIGTERM', () => resolve('SIGTERM'))
  })
}
