import type { SQL } from 'bun'
import { beforeEach, expect, test } from 'bun:test'
import { collectors } from './collectors/index.ts'
import { migratedDb } from './pg/fixture.ts'
import { describePg } from './pg/testing.ts'
import {
  attributionHealth,
  formatAttributionHealth,
  formatPassHealth,
  formatUnpricedMax,
  passHealth,
  captureHealth,
  formatCaptureHealth,
  REPO_NULL_SHARE_LIMIT,
  staleSources,
  unpricedMaxModels,
} from './report.ts'

const pg = migratedDb()
let sql: SQL

/** Inside a database block only: the pure tests of this file must not wait for Postgres. */
function freshDb(): void {
  beforeEach(async () => {
    sql = await pg.reset()
  })
}

/** Records of a source at the given timestamps; only `source` and `ts` matter to the freshness judgement. */
async function seed(rows: Array<[string, string]>): Promise<void> {
  for (const [source, ts] of rows) {
    await sql`
      INSERT INTO usage.records (source, source_id, grain, ts, billing, lane)
      VALUES (${source}, ${`${source}-${ts}`}, 'message', ${ts}::timestamptz, 'unknown', 'other')`
  }
}

const NOW = new Date('2026-10-22T12:00:00Z')
const present = (source: string, staleAfterHours: number | null) => ({
  source,
  staleAfterHours,
  available: () => true,
})

describePg('staleSources (Postgres)', () => {
  freshDb()

  test('flags a source whose newest row is older than its cadence', async () => {
    await seed([
      ['a', '2026-10-13T12:34:00Z'],
      ['b', '2026-10-22T11:00:00Z'],
    ])
    const stale = await staleSources(sql, [present('a', 48), present('b', 48)], NOW)
    expect(stale.map((s) => s.source)).toEqual(['a'])
    expect(stale[0]).toMatchObject({ newestTs: '2026-10-13T12:34:00.000Z', limitHours: 48 })
  })

  test("the newest of a source's rows counts, not the first", async () => {
    await seed([
      ['a', '2026-10-01T00:00:00Z'],
      ['a', '2026-10-22T10:00:00Z'],
    ])
    expect(await staleSources(sql, [present('a', 48)], NOW)).toEqual([])
  })

  test('a present source with no rows is stale; null cadence and absent sources are ignored', async () => {
    const absent = { source: 'gone', staleAfterHours: 24, available: () => false }
    const stale = await staleSources(
      sql,
      [present('empty', 24), present('legacy', null), absent],
      NOW,
    )
    expect(stale.map((s) => s.source)).toEqual(['empty'])
  })

  test('a vanished store that once produced rows is stale; a future-dated newest row is not fresh', async () => {
    await seed([
      ['moved', '2026-10-13T12:00:00Z'],
      ['future', '2030-01-01T00:00:00Z'],
    ])
    const moved = { source: 'moved', staleAfterHours: 48, available: () => false }
    const stale = await staleSources(sql, [moved, present('future', 48)], NOW)
    expect(stale.map((s) => s.source)).toEqual(['moved', 'future'])
  })

  test('age exactly at the limit is fresh', async () => {
    await seed([['a', '2026-10-20T12:00:00Z']])
    expect(await staleSources(sql, [present('a', 48)], NOW)).toEqual([])
  })

  test('a source with its own freshness probe (no records) is judged on that', async () => {
    const probe = (newest: string | null) => ({
      ...present('portal', 48),
      newest: async () => newest,
    })
    expect((await staleSources(sql, [probe('2026-10-22T00:00:00.000Z')], NOW)).length).toBe(0)
    expect(
      (await staleSources(sql, [probe('2026-10-10T00:00:00.000Z')], NOW)).map((s) => s.source),
    ).toEqual(['portal'])
  })
})

/** One record with a repo (or none) and a token count; `project` is the project_raw the NULL-repo shapes are read from. */
async function put(o: {
  id: string
  repo: string | null
  tokens: number
  ts?: string
  project?: string
  source?: string
}): Promise<void> {
  await sql`
    INSERT INTO usage.records (source, source_id, grain, ts, billing, lane, repo, project_raw, input_tokens)
    VALUES (${o.source ?? 'claude-code'}, ${o.id}, 'message', ${o.ts ?? '2026-10-21T12:00:00Z'}::timestamptz, 'unknown', 'other',
            ${o.repo}, ${o.project ?? null}, ${o.tokens})`
}

describePg('attributionHealth (Postgres)', () => {
  freshDb()

  const known = new Set(['argo', 'iu/epos-tool-athena'])

  test('passes when every repo is known and few tokens are unattributed', async () => {
    await put({ id: 'a', repo: 'argo', tokens: 950 })
    await put({ id: 'b', repo: null, tokens: 50 })
    const h = await attributionHealth(sql, { known, now: NOW })
    expect(h).toMatchObject({ unknownRepos: [], ok: true })
    expect(h.nullShare).toBeCloseTo(0.05)
    expect(formatAttributionHealth(h)).toBe('')
  })

  test('an unknown repo fails and is listed with its rows', async () => {
    await put({ id: 'a', repo: 'argo', tokens: 1000 })
    await put({ id: 'b', repo: 'worktrees', tokens: 1 })
    await put({ id: 'c', repo: 'worktrees', tokens: 1 })
    const h = await attributionHealth(sql, { known, now: NOW })
    expect(h.ok).toBe(false)
    expect(h.unknownRepos).toEqual([{ repo: 'worktrees', rows: 2 }])
    expect(formatAttributionHealth(h)).toContain('worktrees (2 rows)')
  })

  test('a NULL share over the limit fails and names the heaviest project_raw shapes, uuids folded', async () => {
    await put({ id: 'a', repo: 'argo', tokens: 500 })
    await put({
      id: 'b',
      repo: null,
      tokens: 300,
      project: '/h/.local/state/sideclaw/worktrees/d1cef3da-967c-4752-9154-e638f682efbe',
    })
    await put({
      id: 'c',
      repo: null,
      tokens: 200,
      project: '/h/.local/state/sideclaw/worktrees/67aa96ae-1d0e-4466-a8f1-cd3a42eae43f',
    })
    const h = await attributionHealth(sql, { known, now: NOW })
    expect(h.ok).toBe(false)
    expect(h.nullShare).toBeCloseTo(0.5)
    expect(h.shapes).toEqual([
      { shape: 'claude-code | /h/.local/state/sideclaw/worktrees/<uuid>', tokens: 500 },
    ])
    expect(formatAttributionHealth(h)).toContain('50.0%')
  })

  test('the limit is injectable and the default is 10%', async () => {
    expect(REPO_NULL_SHARE_LIMIT).toBe(0.1)
    await put({ id: 'a', repo: 'argo', tokens: 800 })
    await put({ id: 'b', repo: null, tokens: 200 })
    expect((await attributionHealth(sql, { known, now: NOW })).ok).toBe(false)
    expect((await attributionHealth(sql, { known, now: NOW, limit: 0.3 })).ok).toBe(true)
  })

  test('only the last 7 days of records_unique count: old rows and marked duplicates are ignored', async () => {
    await put({ id: 'old', repo: 'gone', tokens: 1000, ts: '2026-10-01T00:00:00Z' })
    await put({ id: 'a', repo: 'argo', tokens: 100 })
    await put({ id: 'dup', repo: 'dup-repo', tokens: 100 })
    await sql`INSERT INTO usage.record_duplicates (record_id, duplicate_of, rule)
              SELECT d.id, a.id, 'test' FROM usage.records d, usage.records a WHERE d.source_id = 'dup' AND a.source_id = 'a'`
    const got = await attributionHealth(sql, { known, now: NOW })
    expect(got).toMatchObject({ unknownRepos: [], ok: true, nullShare: 0 })
  })

  test('no tokens at all is healthy', async () => {
    expect(await attributionHealth(sql, { known, now: NOW })).toMatchObject({
      nullShare: null,
      ok: true,
    })
  })
})

describePg('unpricedMaxModels (Postgres)', () => {
  freshDb()

  const NOW = new Date('2026-11-17T12:00:00Z')
  let n = 0
  async function records(
    model: string,
    count: number,
    opts: { cost?: number | null; ts?: string; billing?: string } = {},
  ) {
    for (let i = 0; i < count; i++)
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account, lane, model, cost_usd)
          VALUES ('claude-code', ${`u${++n}`}, 'message', ${opts.ts ?? '2026-11-16T10:00:00Z'}::timestamptz, ${opts.billing ?? 'max'}, 'a', 'other', ${model}, ${opts.cost ?? null})`
  }

  test('names a model with more than 100 unpriced Max records in the last 7 days', async () => {
    await records('model-x', 101)
    const found = await unpricedMaxModels(sql, { now: NOW })
    expect(found.map((m) => [m.model, m.rows])).toEqual([['model-x', 101]])
    expect(formatUnpricedMax(found)).toContain('model-x has 101 Max records without a price')
  })

  test('100 records, priced records, old records, other billing and the synthetic placeholder do not count', async () => {
    await records('few', 100)
    await records('priced', 150, { cost: 1 })
    await records('old', 150, { ts: '2026-11-01T00:00:00Z' })
    await records('metered', 150, { billing: 'api_key' })
    await records('<synthetic>', 150)
    expect(await unpricedMaxModels(sql, { now: NOW })).toEqual([])
    expect(await unpricedMaxModels(sql, { now: NOW, limit: 99 })).toHaveLength(1)
  })
})

describePg('passHealth (Postgres)', () => {
  freshDb()

  const PASS_NOW = new Date('2026-12-16T12:00:00Z')
  const put = (source: string, status: 'ok' | 'error', runAt: string, note: string | null = null) =>
    sql`
      INSERT INTO usage.collector_state (source, last_run_at, last_status, last_note)
      VALUES (${source}, ${runAt}::timestamptz, ${status}, ${note})`

  test('an errored pass is a problem and its line names the pass, the time and the note', async () => {
    await put('repair', 'error', '2026-12-16T10:00:00Z', 'connection refused')
    const problems = await passHealth(sql, PASS_NOW)
    expect(problems).toEqual([
      {
        source: 'repair',
        kind: 'error',
        lastRunAt: '2026-12-16T10:00:00.000Z',
        note: 'connection refused',
      },
    ])
    expect(formatPassHealth(problems)).toBe(
      'pass: repair is in status error since 2026-12-16T10:00:00.000Z: connection refused',
    )
  })

  test('a credit row is stopped after 3 hours, fresh before; exactly 3 hours is fresh', async () => {
    await put('credit', 'ok', '2026-12-16T08:00:00Z')
    expect((await passHealth(sql, PASS_NOW)).map((p) => [p.source, p.kind])).toEqual([
      ['credit', 'stopped'],
    ])
    await sql`UPDATE usage.collector_state SET last_run_at = '2026-12-16T10:00:00Z'`
    expect(await passHealth(sql, PASS_NOW)).toEqual([])
    await sql`UPDATE usage.collector_state SET last_run_at = '2026-12-16T09:00:00Z'`
    expect(await passHealth(sql, PASS_NOW)).toEqual([])
  })

  test('window-share ages like credit; an old account-picks row is none, an errored one is a problem', async () => {
    await put('window-share', 'ok', '2026-12-15T00:00:00Z')
    await put('account-picks', 'ok', '2026-12-01T00:00:00Z')
    expect((await passHealth(sql, PASS_NOW)).map((p) => p.source)).toEqual(['window-share'])
    await put('account-picks', 'error', '2026-12-16T11:00:00Z', 'x').catch(
      () =>
        sql`UPDATE usage.collector_state SET last_status = 'error' WHERE source = 'account-picks'`,
    )
    expect((await passHealth(sql, PASS_NOW)).map((p) => [p.source, p.kind])).toEqual([
      ['window-share', 'stopped'],
      ['account-picks', 'error'],
    ])
  })

  test('the cube pass ages like credit', async () => {
    await put('cube', 'ok', '2026-12-16T08:00:00Z')
    expect((await passHealth(sql, PASS_NOW)).map((p) => [p.source, p.kind])).toEqual([
      ['cube', 'stopped'],
    ])
  })

  test('no rows, and rows of other sources, are no problem', async () => {
    expect(await passHealth(sql, PASS_NOW)).toEqual([])
    await put('claude-code', 'error', '2026-12-01T00:00:00Z')
    expect(await passHealth(sql, PASS_NOW)).toEqual([])
  })
})

test('every registered collector declares its cadence (a number, or null for legacy/dormant)', () => {
  for (const c of collectors)
    expect(c.staleAfterHours === null || typeof c.staleAfterHours === 'number').toBe(true)
})

describePg('captureHealth (Postgres)', () => {
  freshDb()

  const NOW_C = new Date('2026-12-30T12:30:00Z')
  const call = (
    id: string,
    ts: string,
    effort: string | null,
    over: Record<string, unknown> = {},
  ) => {
    const row = {
      source: 'gateway',
      path: '/anthropic/v1/messages',
      model: 'claude-haiku-5-5',
      outcome: 'ok',
      ...over,
    }
    return sql`
      INSERT INTO usage.records (source, source_id, grain, ts, model, effort, outcome, lane, lane_detail, raw)
      VALUES (${row.source}, ${id}, 'message', ${ts}::timestamptz, ${row.model}, ${effort}, ${row.outcome}, 'other',
              ${{ caller: 'argo' }}::jsonb, ${{ path: row.path }}::jsonb)`
  }

  test('text calls without an effort fail and name the caller; other paths, errors and old rows do not count', async () => {
    await call('a', '2026-12-30T10:00:00Z', 'low')
    await call('b', '2026-12-30T10:01:00Z', 'default')
    await call('audio', '2026-12-30T10:02:00Z', null, { path: '/openai/v1/audio/speech' })
    await call('failed', '2026-12-30T10:03:00Z', null, { outcome: 'error' })
    await call('old', '2026-12-29T10:03:00Z', null)
    await call('synthetic', '2026-12-30T10:03:00Z', null, {
      source: 'claude-code',
      model: '<synthetic>',
    })
    expect(await captureHealth(sql, { now: NOW_C })).toMatchObject({
      textCalls: 2,
      noEffort: 0,
      ok: true,
    })
    await call('c', '2026-12-30T10:04:00Z', null)
    const bad = await captureHealth(sql, { now: NOW_C })
    expect(bad).toMatchObject({ textCalls: 3, noEffort: 1, callers: ['argo (1 of 3)'], ok: false })
    expect(formatCaptureHealth(bad)).toContain('1 of 3 text calls')
    expect(
      await captureHealth(sql, { now: NOW_C, effortSince: '2026-12-30T11:00:00Z' }),
    ).toMatchObject({ ok: true })
  })

  test('a cube that disagrees with the records fails', async () => {
    await call('a', '2026-12-30T10:00:00Z', 'low')
    await sql`SELECT usage.refresh_hourly()`
    expect(await captureHealth(sql, { now: NOW_C })).toMatchObject({
      recordCalls: 1,
      cubeCalls: 1,
      ok: true,
    })
    await sql`DELETE FROM usage.records_hourly`
    const bad = await captureHealth(sql, { now: NOW_C })
    expect(bad).toMatchObject({ recordCalls: 1, cubeCalls: 0, ok: false })
    expect(formatCaptureHealth(bad)).toContain('hourly cube holds 0 calls')
  })
})
