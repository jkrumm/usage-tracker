import { beforeAll, expect, test } from 'bun:test'
import { migrate } from './migrate.ts'
import { describePg, scratchDb } from './testing.ts'

describePg('usage.records unlinked gateway lookup', () => {
  const db = scratchDb()

  beforeAll(async () => {
    const sql = await db.connect()
    await migrate(sql)
    await sql`INSERT INTO usage.sessions (source, source_session_id, lane) VALUES ('gateway', 'linked', 'worker')`
    await sql`
      INSERT INTO usage.records (source, source_id, grain, ts, session_id, lane_detail)
      SELECT 'gateway', 'linked-' || n, 'message', now(), s.id, jsonb_build_object('session', 'linked')
      FROM generate_series(1, 20000) n, usage.sessions s`
    await sql`
      INSERT INTO usage.records (source, source_id, grain, ts, lane_detail)
      SELECT 'gateway', 'unlinked-' || n, 'message', now(),
             CASE WHEN n % 100 = 0 THEN jsonb_build_object('session', 'lead-' || n) ELSE '{}'::jsonb END
      FROM generate_series(1, 5000) n`
    await sql`ANALYZE usage.records`
  })

  // The second arm of the factory's recordsOfSessions: its source and session_id conditions are literals there too.
  test("a lead's unlinked gateway records are found by the partial index on the session key", async () => {
    const sql = await db.connect()
    const plan = await sql`
      EXPLAIN SELECT * FROM usage.records_unique
      WHERE source = 'gateway' AND session_id IS NULL
        AND lane_detail->>'session' = ANY(${sql.array(['lead-100', 'ses_lead-100'], 'TEXT')})`
    const text = plan.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n')
    expect(text).toContain('records_unlinked_session_idx')
  })
})
