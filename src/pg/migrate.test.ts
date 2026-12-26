import { afterAll, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MIGRATIONS_DIR, migrate, readMigrations } from './migrate.ts'
import { describePg, scratchDb } from './testing.ts'

describePg('pg migrations', () => {
  const db = scratchDb()
  const files = readMigrations()
  // Created on first use (a skipped suite still runs this body) and removed once, after the suite.
  let tmp: string | undefined
  afterAll(() => tmp && rmSync(tmp, { recursive: true, force: true }))
  const freshDir = (name: string) => {
    tmp ??= mkdtempSync(join(tmpdir(), 'mig-'))
    const dir = join(tmp, name)
    mkdirSync(dir)
    return dir
  }

  test('from empty applies every file, the second run is a no-op', async () => {
    const sql = await db.connect()
    const first = await migrate(sql)
    expect(first.applied.length).toBe(files.length)
    expect(first.alreadyApplied).toBe(0)

    const second = await migrate(sql)
    expect(second.applied).toEqual([])
    expect(second.alreadyApplied).toBe(files.length)

    const rows =
      await sql`SELECT version, name, checksum FROM usage.schema_migrations ORDER BY version`
    expect(rows.map((r: { version: number }) => r.version)).toEqual(files.map((f) => f.version))
    expect(rows[0].checksum).toBe(files[0]?.checksum)
  })

  test('creates the target tables with the v2 keys', async () => {
    const sql = await db.connect()
    const tables =
      await sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'usage' ORDER BY 1`
    expect(tables.map((t: { table_name: string }) => t.table_name)).toEqual([
      'account_picks',
      'account_plans',
      'collector_state',
      'credit_cycles',
      'gateway_picks',
      'hourly_dirty',
      'iu_portal_cost',
      'iu_portal_total',
      'lane_signals',
      'platform_cost',
      'price_aliases',
      'price_overrides',
      'prices',
      'quota_samples',
      'record_duplicates',
      'records',
      'records_cube',
      'records_hourly',
      'records_unique',
      'schema_migrations',
      'session_env',
      'session_events',
      'session_repo',
      'session_signals',
      'session_week_share',
      'sessions',
      'tool_outcomes',
      'week_weights',
      'window_attribution',
      'window_intervals',
      'window_quiet_intervals',
      'window_readings',
    ])
    // Stored since migration 0023 (information_schema.tables does not list materialized views).
    const stored = await sql`SELECT matviewname FROM pg_matviews WHERE schemaname = 'usage'`
    expect(stored.map((t: { matviewname: string }) => t.matviewname)).toEqual([
      'session_window_share',
    ])
    const [{ n }] = await sql`
      SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'usage' AND tablename = 'records'`
    expect(n).toBe(9)
  })

  test('a changed applied file is refused', async () => {
    const sql = await db.connect()
    const dir = freshDir('changed')
    writeFileSync(join(dir, '0200_a.sql'), 'CREATE TABLE usage.t1 (id int);')
    await migrate(sql, { dir })
    writeFileSync(join(dir, '0200_a.sql'), 'CREATE TABLE usage.t1 (id bigint);')
    await expect(migrate(sql, { dir })).rejects.toThrow(/changed after it was applied/)
  })

  test('a failing file rolls back and leaves no row behind', async () => {
    const sql = await db.connect()
    const dir = freshDir('bad')
    writeFileSync(join(dir, '0090_bad.sql'), 'CREATE TABLE usage.half (id int); SELECT 1/0;')
    await expect(migrate(sql, { dir })).rejects.toThrow()
    const [{ n }] =
      await sql`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'usage' AND table_name = 'half'`
    expect(n).toBe(0)
    const [{ m }] =
      await sql`SELECT count(*)::int AS m FROM usage.schema_migrations WHERE version = 90`
    expect(m).toBe(0)
  })

  test('concurrent runners serialise on the advisory lock', async () => {
    const sql = await db.connect()
    const dir = freshDir('race')
    writeFileSync(join(dir, '0100_race.sql'), 'CREATE TABLE usage.race (id int);')
    const results = await Promise.all([migrate(sql, { dir }), migrate(sql, { dir })])
    expect(results.map((r) => r.applied.length).sort((a, b) => a - b)).toEqual([0, 1])
  })
})

describePg('pg migrations: upgrading a populated database', () => {
  const db = scratchDb()
  let tmp: string | undefined
  afterAll(() => tmp && rmSync(tmp, { recursive: true, force: true }))

  test('0014 leaves the existing records and sessions byte-for-byte unchanged', async () => {
    const sql = await db.connect()
    tmp = mkdtempSync(join(tmpdir(), 'mig-up-'))
    const upTo0013 = join(tmp, 'v13')
    mkdirSync(upTo0013)
    for (const f of readMigrations().filter((m) => m.version <= 13)) {
      const name = `${String(f.version).padStart(4, '0')}_${f.name}.sql`
      copyFileSync(join(MIGRATIONS_DIR, name), join(upTo0013, name))
    }
    await migrate(sql, { dir: upTo0013 })

    for (const [i, billing] of ['max', 'api_key', 'unknown'].entries()) {
      const [{ id }] = await sql`
        INSERT INTO usage.sessions (source, source_session_id, lane, billing, account, api_key)
        VALUES ('claude-code', ${`s${i}`}, 'interactive', ${billing},
                ${billing === 'max' ? 'me' : null}, ${billing === 'api_key' ? 'personal' : null})
        RETURNING id`
      await sql`
        INSERT INTO usage.records (source, source_id, grain, ts, session_id, billing, account, api_key, input_tokens, cost_usd, cost_source)
        VALUES ('claude-code', ${`r${i}`}, 'message', '2026-10-30T10:00:00Z', ${id}, ${billing},
                ${billing === 'max' ? 'me' : null}, ${billing === 'api_key' ? 'personal' : null}, ${100 + i}, ${i + 0.5}, 'reported')`
    }
    const snapshot = async () => ({
      records: await sql`SELECT to_jsonb(r) AS j FROM usage.records r ORDER BY source_id`,
      sessions: await sql`SELECT to_jsonb(s) AS j FROM usage.sessions s ORDER BY source_session_id`,
    })
    const before = await snapshot()
    expect(before.records.length).toBe(3)

    const result = await migrate(sql)
    expect(result.applied).toContain('0014_api_credit')
    expect(await snapshot()).toEqual(before)

    // the widened CHECK is live on the upgraded database
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account) VALUES ('gateway', 'g1', 'message', now(), 'api_credit', 'me')`
  })
})

describePg('pg migrations: retired collector state', () => {
  const db = scratchDb()
  let tmp: string | undefined
  afterAll(() => tmp && rmSync(tmp, { recursive: true, force: true }))

  test('0029 deletes only the state rows of the retired sources', async () => {
    const sql = await db.connect()
    tmp = mkdtempSync(join(tmpdir(), 'mig-state-'))
    const upTo0028 = join(tmp, 'v28')
    mkdirSync(upTo0028)
    for (const f of readMigrations().filter((m) => m.version <= 28)) {
      const name = `${String(f.version).padStart(4, '0')}_${f.name}.sql`
      copyFileSync(join(MIGRATIONS_DIR, name), join(upTo0028, name))
    }
    await migrate(sql, { dir: upTo0028 })

    for (const source of [
      'agent-gateway-iu',
      'agent-gateway-opencode',
      'agent-gateway-sessions',
      'audio-gateway',
      'audio-gateway-vps',
      'research-gateway',
      'modelpick',
      'claude-code',
    ]) {
      await sql`INSERT INTO usage.collector_state (source) VALUES (${source})`
    }

    const result = await migrate(sql)
    expect(result.applied).toContain('0029_drop_retired_collector_state')
    const left = await sql`SELECT source FROM usage.collector_state`
    expect(left.map((r: { source: string }) => r.source)).toEqual(['claude-code'])
  })
})
