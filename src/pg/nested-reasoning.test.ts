import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { migratedDb } from './fixture.ts'
import { describePg } from './testing.ts'

const MIGRATION = join(import.meta.dir, '../../migrations/pg/0040_claude_code_nested_reasoning.sql')

describePg('migration 0040, nested reasoning (Postgres)', () => {
  const db = migratedDb()

  test('splits unmarked claude-code rows once and leaves the rest', async () => {
    const sql = await db.sql()
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, lane, output_tokens, reasoning_tokens, raw)
      VALUES ('claude-code', 'old', 'message', now(), 'max', 'interactive', 994, 764, '{}'),
             ('claude-code', 'new', 'message', now(), 'max', 'interactive', 230, 764, '{"nestedReasoningSplit": true}'),
             ('gateway', 'other', 'message', now(), 'api_key', 'other', 994, 764, NULL)`
    const migration = await Bun.file(MIGRATION).text()
    await sql.unsafe(migration)
    await sql.unsafe(migration)
    const rows =
      await sql`SELECT source_id, output_tokens::int AS output FROM usage.records ORDER BY source_id`
    expect([...rows]).toEqual([
      { source_id: 'new', output: 230 },
      { source_id: 'old', output: 230 },
      { source_id: 'other', output: 994 },
    ])
  })
})
