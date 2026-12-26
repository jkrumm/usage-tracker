import { SQL } from 'bun'
import { afterAll, describe } from 'bun:test'
import { startTestDatabase, type TestDatabase, type TestTemplate } from 'basalt-server/test'

// Postgres test harness: a private cluster per test run (basalt-server/test), never a running server. It needs the
// PostgreSQL server binaries; without them the suites fail, they never skip.

export const describePg: (name: string, fn: () => void) => void = describe

/**
 * A scratch database for the current suite, empty or a copy of `template`. Call inside describePg; dropped in
 * afterAll.
 */
export function scratchDb(template?: TestTemplate): { connect(): Promise<SQL> } {
  let database: Promise<TestDatabase> | undefined
  const opened: SQL[] = []

  afterAll(async () => {
    for (const s of opened) await s.close({ timeout: 1 }).catch(() => undefined)
    if (database) await (await database).stop()
  })

  return {
    async connect() {
      database ??= startTestDatabase(template ? { template } : {})
      const sql = new SQL({ url: (await database).url, max: 4 })
      opened.push(sql)
      return sql
    },
  }
}
