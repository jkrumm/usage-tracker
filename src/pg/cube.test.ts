import { beforeEach, expect, test } from 'bun:test'
import type { SQL } from 'bun'
import { refreshCube } from './cube.ts'
import { migratedDb } from './fixture.ts'
import { describePg } from './testing.ts'

// Migration 0034: usage.model_class, the hourly cube and its marks (docs/usage-schema.md §Hourly cube).

const pg = migratedDb()
let db: SQL

beforeEach(async () => {
  db = await pg.reset()
  await refreshCube(db)
})

const CLASSES: Array<[model: string | null, cls: string | null]> = [
  ['claude-sonnet-5-6', 'claude-sonnet'],
  ['claude-sonnet-5', 'claude-sonnet'],
  ['claude-3-5-sonnet-latest', 'claude-sonnet'],
  ['claude-haiku-4-5-20251001-v1:0', 'claude-haiku'],
  ['gpt-6.1-terra', 'gpt-terra'],
  ['gpt-4o-mini', 'gpt-mini'],
  ['gpt-5', 'gpt'],
  ['deepseek-v4.1-flash-1214', 'deepseek-flash'],
  ['gemini-3.8-flash-lite-tts', 'gemini-flash-lite-tts'],
  ['gemini-3.1-pro-preview', 'gemini-pro'],
  ['kimi-k2.7-code', 'kimi-code'],
  ['glm-5.3', 'glm'],
  ['glm-5-4', 'glm'],
  ['qwen3.8-max', 'qwen-max'],
  ['hy4', 'hy'],
  ['sonar', 'sonar'],
  ['microsoft-decision-1', 'microsoft-decision'],
  ['<synthetic>', null],
  ['', null],
  [null, null],
]

interface Row {
  source?: string
  id: string
  ts: string
  model?: string
  effort?: string
  cost?: number | null
  lane?: string
  detail?: object
}

const insert = (r: Row, sql: SQL = db) => sql`
  INSERT INTO usage.records (source, source_id, grain, ts, model, effort, lane, lane_detail, input_tokens, output_tokens, cost_usd)
  VALUES (${r.source ?? 'claude-code'}, ${r.id}, 'message', ${r.ts}::timestamptz, ${r.model ?? 'claude-sonnet-5-6'},
          ${r.effort ?? null}, ${r.lane ?? 'lead'}, ${r.detail ?? null}::jsonb, 10, 5, ${r.cost === undefined ? 1 : r.cost})`

const dirty = async () =>
  Number((await db`SELECT count(DISTINCT hour)::int AS n FROM usage.hourly_dirty`)[0].n)

/** The cube and the records must say the same, whatever is refreshed and whatever is still marked. */
async function expectParity() {
  const [cube] =
    await db`SELECT coalesce(sum(calls), 0)::int AS calls, coalesce(sum(cost_usd), 0)::float8 AS usd, coalesce(sum(input_tokens), 0)::int AS input FROM usage.records_cube`
  const [records] =
    await db`SELECT count(*)::int AS calls, coalesce(sum(cost_usd), 0)::float8 AS usd, coalesce(sum(input_tokens), 0)::int AS input FROM usage.records_unique`
  expect(cube).toEqual(records)
}

describePg('hourly cube', () => {
  test('a model class drops the version, the date and the release words', async () => {
    for (const [model, cls] of CLASSES) {
      const [row] = await db`SELECT usage.model_class(${model}::text) AS cls`
      expect([model, row.cls]).toEqual([model, cls])
    }
  })

  test('a write is in the cube at once, and a refresh stores it without changing a figure', async () => {
    await insert({ id: 'a', ts: '2026-12-01T10:05:00Z', effort: 'low' })
    await insert({ id: 'b', ts: '2026-12-01T10:55:00Z', effort: 'low' })
    await insert({ id: 'c', ts: '2026-12-01T11:00:00Z', effort: 'medium', cost: null })
    expect(await dirty()).toBe(2)
    await expectParity()
    expect(await refreshCube(db)).toEqual({ hours: 2 })
    expect(await dirty()).toBe(0)
    await expectParity()
    const rows =
      await db`SELECT to_char(hour AT TIME ZONE 'UTC', 'HH24') AS h, model_class, effort, calls::int, unpriced_calls::int AS unpriced, cost_usd::float8 AS usd FROM usage.records_cube ORDER BY hour`
    expect([...rows]).toEqual([
      { h: '10', model_class: 'claude-sonnet', effort: 'low', calls: 2, unpriced: 0, usd: 2 },
      { h: '11', model_class: 'claude-sonnet', effort: 'medium', calls: 1, unpriced: 1, usd: 0 },
    ])
    expect(await refreshCube(db)).toEqual({ hours: 0 })
  })

  test('an update, a moved timestamp, a delete and a duplicate mark each reach the stored hours', async () => {
    await insert({ id: 'a', ts: '2026-12-01T10:05:00Z' })
    await insert({ id: 'b', ts: '2026-12-01T10:06:00Z' })
    await insert({ id: 'c', ts: '2026-12-01T12:06:00Z' })
    await refreshCube(db)
    await db`UPDATE usage.records SET cost_usd = 7 WHERE source_id = 'a'`
    await expectParity()
    await refreshCube(db)
    await db`UPDATE usage.records SET ts = '2026-12-01T15:00:00Z' WHERE source_id = 'a'`
    expect(await dirty()).toBe(2)
    await refreshCube(db)
    await expectParity()
    await db`INSERT INTO usage.record_duplicates (record_id, duplicate_of, rule)
      SELECT b.id, c.id, 'test' FROM usage.records b, usage.records c WHERE b.source_id = 'b' AND c.source_id = 'c'`
    await expectParity()
    await refreshCube(db)
    await expectParity()
    await db`DELETE FROM usage.record_duplicates`
    await refreshCube(db)
    await expectParity()
    await db`DELETE FROM usage.records WHERE source_id = 'c'`
    await refreshCube(db)
    await expectParity()
    expect(Number((await db`SELECT sum(calls)::int AS n FROM usage.records_cube`)[0].n)).toBe(2)
  })

  test('a range read sums only the marked hours inside it', async () => {
    for (const h of ['08', '09', '10']) await insert({ id: h, ts: `2026-12-01T${h}:05:00Z` })
    const plan =
      await db`EXPLAIN (ANALYZE, FORMAT TEXT) SELECT sum(calls) FROM usage.records_cube WHERE hour >= '2026-12-01T10:00:00Z'`
    const text = plan.map((r: Record<string, string>) => r['QUERY PLAN']).join('\n')
    expect(text).not.toContain('Function Scan')
    expect(text).toContain('One-Time Filter')
    const [row] =
      await db`SELECT sum(calls)::int AS n FROM usage.records_cube WHERE hour >= '2026-12-01T10:00:00Z'`
    expect(row.n).toBe(1)
  })

  test('a refresh during an open write does not lose the write', async () => {
    await insert({ id: 'a', ts: '2026-12-01T10:05:00Z' })
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let wrote = () => {}
    const written = new Promise<void>((resolve) => (wrote = resolve))
    const open = db.begin(async (tx) => {
      await insert({ id: 'b', ts: '2026-12-01T10:06:00Z' }, tx)
      wrote()
      await held
    })
    await written
    await refreshCube(db)
    release()
    await open
    expect(await dirty()).toBe(1)
    await expectParity()
    await refreshCube(db)
    await expectParity()
  })

  test('the mini has one name, a step is an agw step, and no filter value is an empty string', async () => {
    await insert({
      id: 'g',
      ts: '2026-12-01T10:05:00Z',
      source: 'gateway',
      lane: 'agw_workflow',
      detail: { workflow: 'research', step: 'worker' },
    })
    await db`UPDATE usage.records SET machine = 'mini', effort = '' WHERE source_id = 'g'`
    const [row] = await db`SELECT machine, step, tool, effort FROM usage.records_cube`
    expect(row).toEqual({
      machine: 'Mac mini (M2 Pro)',
      step: 'worker',
      tool: 'research',
      effort: null,
    })
  })
})
