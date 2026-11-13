// Local SQLite snapshot only; no bridge, SSH, API request, or hardware action.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { appRoot } from '../server/pilot-config.mjs'
const source = resolve(appRoot, '.state/demo.sqlite')
const output = resolve(appRoot, '.state/pre-manual-retry-' + randomUUID() + '.sqlite')
const db = new DatabaseSync(source)
try {
  const busy = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')").get().n
  if (busy) throw new Error('有執行中工作，不更新服務')
  db.exec("VACUUM INTO '" + output.replaceAll("'", "''") + "'")
  console.log(JSON.stringify({ source, backup: output, busy, hardwareActionsExecuted: false }))
} finally { db.close() }
