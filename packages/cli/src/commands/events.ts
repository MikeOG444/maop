import { parseArgs } from '../args.ts'
import { openContext } from '../context.ts'
import { bold, renderEvent, waitForShutdown } from '../output.ts'

const HELP = `${bold('maop events')} — the append-only audit log

Usage: maop events [--task id] [--follow] [--limit n]

Prints recent events (time, type, task, actor, data). With --follow it
keeps polling the shared record every second until interrupted.`

export async function cmdEvents(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { task: 'string', follow: 'boolean', limit: 'number' }, 'events')
  if (args.helpRequested) {
    console.log(HELP)
    return 0
  }
  const { store } = openContext()
  const taskId = args.str('task')
  const limit = args.int('limit') ?? 50

  const recent = store.listEvents({ taskId, limit })
  for (const e of recent) console.log(renderEvent(e))

  if (!args.bool('follow')) {
    if (recent.length === 0) console.log('no events')
    store.close()
    return 0
  }

  // Follow from the global high-water mark so only genuinely new events print;
  // afterSeq then walks forward over matching events only.
  const row = store.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM events`).get() as { m: number }
  let lastSeq = row.m
  const timer = setInterval(() => {
    const batch = store.listEvents({ taskId, afterSeq: lastSeq, limit: 500 })
    for (const e of batch) {
      console.log(renderEvent(e))
      if (e.seq > lastSeq) lastSeq = e.seq
    }
  }, 1000)

  await waitForShutdown()
  clearInterval(timer)
  store.close()
  return 0
}
