#!/usr/bin/env -S npx tsx
import { runCli } from './index.ts'

// Output piped into a reader that exits early (maop result … | head) is not
// an error: stop quietly instead of throwing an unhandled EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0)
    throw err
  })
}

process.exitCode = await runCli(process.argv.slice(2))
