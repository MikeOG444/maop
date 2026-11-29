import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { MaopConfigSchema, Store } from '@maop/core'
import { loadCatalog, scaffoldDefaultCatalog } from '@maop/catalog'
import { Orchestrator } from './orchestrator.ts'

it('stop() closes open dashboard streams before resolving, so nothing reads a store closed after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'maop-shutdown-'))
  scaffoldDefaultCatalog(join(dir, 'catalog'))
  const store = new Store(':memory:')
  const config = { ...MaopConfigSchema.parse({ port: 0 }), root: dir }
  const handle = new Orchestrator({ config, store, catalog: loadCatalog(join(dir, 'catalog')) }).start()
  try {
    await handle.ready
    const res = await fetch(`http://127.0.0.1:${handle.port()}/api/stream`)
    const reader = res.body!.getReader()
    await reader.read() // ': connected'
    await handle.stop()
    // the stream must already be over: a dashboard left open cannot outlive stop()
    const ended = await Promise.race([
      reader.read().then(
        (r) => r.done,
        () => true
      ),
      new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
    ])
    expect(ended).toBe(true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
