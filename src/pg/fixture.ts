import { SQL } from 'bun'
import type { TestTemplate } from 'basalt-server/test'
import { migrate } from './migrate.ts'
import { scratchDb } from './testing.ts'

// A migrated scratch database shared by the tests of one suite: call inside describePg, `reset()` in beforeEach.

const STATE_TABLES = [
  'usage.records',
  'usage.sessions',
  'usage.collector_state',
  'usage.session_env',
  'usage.quota_samples',
  'usage.account_picks',
  'usage.account_plans',
  'usage.week_weights',
  'usage.iu_portal_cost',
  'usage.iu_portal_total',
  'usage.session_events',
  'usage.credit_cycles',
  'usage.gateway_picks',
  'usage.platform_cost',
  // TRUNCATE fires no statement trigger, so the cube and its marks are emptied with the records.
  'usage.records_hourly',
  'usage.hourly_dirty',
]

/** Migrated once per run; every copy also sees the software-factory's `factory` role, so the grants to it apply. */
export const MIGRATED: TestTemplate = {
  key: 'usage-migrated',
  async prepare(url) {
    const sql = new SQL({ url, max: 2 })
    try {
      await sql.unsafe('CREATE ROLE factory')
      await migrate(sql)
    } finally {
      await sql.close()
    }
  },
}

export function migratedDb(): { sql(): Promise<SQL>; reset(): Promise<SQL> } {
  const db = scratchDb(MIGRATED)
  let pool: Promise<SQL> | undefined
  const sql = (): Promise<SQL> => (pool ??= db.connect())
  return {
    sql,
    async reset() {
      const s = await sql()
      await s.unsafe(`TRUNCATE ${STATE_TABLES.join(', ')} RESTART IDENTITY CASCADE`)
      return s
    },
  }
}
