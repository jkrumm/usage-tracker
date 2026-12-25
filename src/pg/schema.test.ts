import { beforeAll, expect, test } from 'bun:test'
import { LANES } from '../lane.ts'
import { migrate } from './migrate.ts'
import { describePg, scratchDb } from './testing.ts'

describePg('usage schema constraints', () => {
  const db = scratchDb()
  const fails = async (run: () => Promise<unknown>) => {
    await expect(run()).rejects.toThrow()
  }

  beforeAll(async () => {
    await migrate(await db.connect())
  })

  test('a record is unique on (source, source_id); machine is only an attribute', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, machine) VALUES ('claude-code', 'req_1', 'message', now(), 'mini')`
    await fails(async () => {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, machine) VALUES ('claude-code', 'req_1', 'message', now(), 'macbook')`
    })
    const rows = await sql`
      INSERT INTO usage.records (source, source_id, grain, ts, machine) VALUES ('claude-code', 'req_1', 'message', now(), 'macbook')
      ON CONFLICT (source, source_id) DO UPDATE SET machine = EXCLUDED.machine RETURNING machine`
    expect(rows[0].machine).toBe('macbook')
  })

  test('the lane vocabulary is a CHECKed set on sessions and records', async () => {
    const sql = await db.connect()
    for (const lane of LANES) {
      await sql`INSERT INTO usage.sessions (source, source_session_id, lane) VALUES ('t', ${`s-${lane}`}, ${lane})`
    }
    await fails(async () => {
      await sql`INSERT INTO usage.sessions (source, source_session_id, lane) VALUES ('t', 'bad', 'wave')`
    })
    await fails(async () => {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, lane) VALUES ('t', 'bad', 'message', now(), 'wave')`
    })
  })

  test('a session is unique per source and a record can point at it', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.sessions (source, source_session_id, lane) VALUES ('t', 's-parent', 'worker')`
    await fails(async () => {
      await sql`INSERT INTO usage.sessions (source, source_session_id, lane) VALUES ('t', 's-parent', 'worker')`
    })
    const [s] = await sql`SELECT id FROM usage.sessions WHERE source_session_id = 's-parent'`
    await sql`INSERT INTO usage.sessions (source, source_session_id, lane, parent_session_id) VALUES ('t', 'child', 'subagent', ${s.id})`
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, session_id, cache_write_5m_tokens, cache_write_1h_tokens)
              VALUES ('t', 'r-session', 'message', now(), ${s.id}, 10, 20)`
    const [r] =
      await sql`SELECT cache_write_5m_tokens, cache_write_1h_tokens, cost_source, billing FROM usage.records WHERE source_id = 'r-session'`
    expect(r).toMatchObject({
      cache_write_5m_tokens: '10',
      cache_write_1h_tokens: '20',
      cost_source: 'none',
      billing: 'unknown',
    })
  })

  test('a gateway sonar row is priced from its tokens, on insert and on re-post; another model keeps its reported cost', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.prices (model_key, valid_from, input, output, source) VALUES ('sonar', '2026-01-01', 1, 1, 'litellm')`
    const post = (id: string, model: string) => sql`
      INSERT INTO usage.records (source, source_id, grain, ts, model, input_tokens, cost_reported_usd, cost_usd, cost_source)
      VALUES ('gateway', ${id}, 'message', now(), ${model}, 1000, 0.0044, 0.0044, 'reported')
      ON CONFLICT (source, source_id) DO UPDATE SET
        cost_reported_usd = EXCLUDED.cost_reported_usd, cost_usd = EXCLUDED.cost_usd,
        cost_source = EXCLUDED.cost_source, price_id = EXCLUDED.price_id`
    const read = async (id: string) => {
      const [r] =
        await sql`SELECT cost_reported_usd::float AS reported, cost_usd::float AS cost, cost_source, price_id FROM usage.records WHERE source_id = ${id}`
      return r
    }
    for (let i = 0; i < 2; i++) {
      await post('r-sonar', 'sonar')
      const sonar = await read('r-sonar')
      expect(sonar).toMatchObject({ reported: null, cost: 0.001, cost_source: 'prices' })
      expect(sonar.price_id).not.toBeNull()
    }
    await post('r-other', 'sonar-pro')
    expect(await read('r-other')).toMatchObject({
      reported: 0.0044,
      cost: 0.0044,
      cost_source: 'reported',
    })
  })

  test('quota samples and picks key like the SQLite tables', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.quota_samples (account, sampled_at, machine, five_hour_pct, seven_day_pct) VALUES ('iu', '2026-10-30T10:00:00Z', 'mini', 40, 12)`
    await fails(async () => {
      await sql`INSERT INTO usage.quota_samples (account, sampled_at, machine, five_hour_pct) VALUES ('iu', '2026-10-30T10:00:00Z', 'mini', 41)`
    })
    await sql`INSERT INTO usage.account_picks (ts, lane, picked, reason, machine, snapshot) VALUES ('2026-10-30T10:00:00Z', 'wave', 'spill', 'no room', 'mini', ${JSON.stringify({ iu: { s: 90, w: 50 } })}::text::jsonb)`
    const [p] = await sql`SELECT snapshot->'iu'->>'s' AS s FROM usage.account_picks`
    expect(p.s).toBe('90')
  })

  test('api_credit is an accepted billing class on records and sessions; an unknown value is still refused', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.sessions (source, source_session_id, lane, billing, account) VALUES ('gateway', 's-credit', 'other', 'api_credit', 'me')`
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account) VALUES ('gateway', 'r-credit', 'message', now(), 'api_credit', 'me2')`
    const [r] = await sql`SELECT billing, account FROM usage.records WHERE source_id = 'r-credit'`
    expect(r).toMatchObject({ billing: 'api_credit', account: 'me2' })
    for (const billing of ['max', 'api_key', 'unknown']) {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing) VALUES ('t', ${`r-${billing}`}, 'message', now(), ${billing})`
    }
    await fails(async () => {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing) VALUES ('gateway', 'r-bad', 'message', now(), 'iu')`
    })
    await fails(async () => {
      await sql`INSERT INTO usage.sessions (source, source_session_id, lane, billing) VALUES ('gateway', 's-bad', 'other', 'credit')`
    })
  })

  test('the api_credit guard: a credit record needs an account and may not carry an IU key', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account) VALUES ('gateway', 'g-ok', 'message', now(), 'api_credit', 'iu')`
    await fails(async () => {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account, api_key) VALUES ('gateway', 'g-key', 'message', now(), 'api_credit', 'me', 'personal')`
    })
    await fails(async () => {
      await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing) VALUES ('gateway', 'g-noacct', 'message', now(), 'api_credit')`
    })
    // the guard is scoped to api_credit: the other classes keep their own rules
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, api_key) VALUES ('t', 'k-ok', 'message', now(), 'api_key', 'personal')`
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing) VALUES ('t', 'u-ok', 'message', now(), 'unknown')`
  })

  test('credit cycles key on (account, cycle_start) and may be open; gateway picks key on (ts, caller, request_id)', async () => {
    const sql = await db.connect()
    await sql`INSERT INTO usage.credit_cycles (account, cycle_start, grant_usd, metered_usd) VALUES ('me', '2026-10-01T00:00:00Z', 200, 12.5)`
    await sql`INSERT INTO usage.credit_cycles (account, cycle_start, cycle_end, grant_usd, metered_usd, reconciled_usd, unspent_usd, closed_at)
              VALUES ('me', '2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z', 200, 150, 149.2, 50.8, '2026-10-01T01:00:00Z')`
    await fails(async () => {
      await sql`INSERT INTO usage.credit_cycles (account, cycle_start, grant_usd, metered_usd) VALUES ('me', '2026-10-01T00:00:00Z', 200, 1)`
    })
    const [open] =
      await sql`SELECT cycle_end, reconciled_usd, unspent_usd, closed_at FROM usage.credit_cycles WHERE cycle_start = '2026-10-01T00:00:00Z'`
    expect(open).toEqual({
      cycle_end: null,
      reconciled_usd: null,
      unspent_usd: null,
      closed_at: null,
    })

    await sql`INSERT INTO usage.gateway_picks (ts, caller, session, picked, reason, machine, request_id) VALUES ('2026-10-30T10:00:00Z', 'agw', NULL, 'iu', 'pool exhausted', 'mini', 'req_1')`
    await sql`INSERT INTO usage.gateway_picks (ts, caller, session, picked, reason, machine, request_id) VALUES ('2026-10-30T10:00:00Z', 'agw', 's1', 'refused', 'no budget', 'mini', 'req_2')`
    await sql`INSERT INTO usage.gateway_picks (ts, caller, session, picked, reason, machine, request_id) VALUES ('2026-10-30T10:00:00Z', 'agw', NULL, 'refused', 're-pick, same ts', 'mini', 'req_1')`
    await fails(async () => {
      await sql`INSERT INTO usage.gateway_picks (ts, caller, picked, reason, machine, request_id) VALUES ('2026-10-30T10:00:00Z', 'agw', 'iu', 'dup', 'mini', 'req_1')`
    })
  })
})
