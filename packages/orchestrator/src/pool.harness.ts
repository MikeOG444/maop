// Test support: a spawnFn that runs each "spawned" worker in-process. It reads
// the same argv the pool would hand a real child, and falls back to the
// child's own config file for anything argv omits, exactly as
// packages/harness/src/main.ts does. The pool's decisions and the workers'
// claim guards therefore run for real, without process start-up cost.
import { EventEmitter } from 'node:events'
import type { ChildProcess, spawn } from 'node:child_process'
import { loadConfig, type MaopConfig, type Store } from '@maop/core'
import type { Catalog } from '@maop/catalog'
import { Worker } from '@maop/harness'

export function inProcessSpawn(store: Store, catalog: Catalog, base: MaopConfig): typeof spawn {
  let pid = 10_000
  return ((_cmd: string, args: readonly string[], opts: { cwd?: string }) => {
    const flag = (name: string) => {
      const i = args.indexOf(`--${name}`)
      return i >= 0 ? args[i + 1] : undefined
    }
    const onDisk = loadConfig(opts.cwd ?? base.root)
    const config: MaopConfig = {
      ...base,
      project: flag('project') ?? onDisk.project,
      pollMs: Number(flag('poll') ?? base.pollMs),
    }
    const worker = new Worker({
      config,
      store,
      catalog,
      roles: (flag('roles') ?? '').split(','),
      projects: flag('projects') === '@active' ? undefined : flag('projects')?.split(','),
      followActiveProjects: flag('projects') === '@active',
      runner: 'mock',
      id: flag('id'),
      idleExitMs: Number(flag('idle-exit')),
    })
    const child = Object.assign(new EventEmitter(), {
      pid: pid++,
      stdout: null,
      stderr: null,
      kill: () => {
        worker.stop()
        return true
      },
    })
    void worker.run().then(
      () => child.emit('close', 0, null),
      () => child.emit('close', 1, null)
    )
    return child as unknown as ChildProcess
  }) as unknown as typeof spawn
}
