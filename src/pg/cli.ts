import { log } from '../log.ts'
import { syncPrices } from '../prices/sync.ts'
import { connect, poolSizeFor } from './connect.ts'
import { migrate } from './migrate.ts'

/** The Postgres commands. Returns the exit code, or null when `cmd` is not one of them. */
export async function runPgCommand(cmd: string): Promise<number | null> {
  if (cmd !== 'pg-migrate' && cmd !== 'prices-sync') return null
  const sql = connect({ max: poolSizeFor(cmd) })
  try {
    if (cmd === 'pg-migrate') {
      const { applied, alreadyApplied } = await migrate(sql, { log })
      process.stdout.write(
        `pg-migrate: ${applied.length} applied, ${alreadyApplied} already applied\n`,
      )
      return 0
    }
    const r = await syncPrices(sql)
    process.stdout.write(
      `prices-sync: ${r.checked} models checked, ${r.inserted} repriced, ${r.unchanged} unchanged, ${r.errors} errors\n`,
    )
    return r.errors > 0 ? 1 : 0
  } finally {
    await sql.close()
  }
}
