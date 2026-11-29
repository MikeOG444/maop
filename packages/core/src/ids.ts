import { randomBytes } from 'node:crypto'

let lastTime = 0
let counter = 0

/**
 * Sortable unique id: millisecond timestamp (base36, padded) + per-ms counter + random suffix.
 * Lexicographic order ≈ creation order, which keeps event and task listings readable.
 */
export function newId(prefix?: string): string {
  const now = Date.now()
  if (now === lastTime) {
    counter += 1
  } else {
    lastTime = now
    counter = 0
  }
  const time = now.toString(36).padStart(9, '0')
  const seq = counter.toString(36).padStart(3, '0')
  const rand = randomBytes(5).toString('hex')
  const id = `${time}${seq}${rand}`
  return prefix ? `${prefix}_${id}` : id
}

export function nowIso(): string {
  return new Date().toISOString()
}
