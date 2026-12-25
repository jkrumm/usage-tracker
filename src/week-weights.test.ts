import { beforeAll, expect, test } from 'bun:test'
import { migratedDb } from './pg/fixture.ts'
import { describePg } from './pg/testing.ts'
import { storeWeekWeights } from './week-weights.ts'

// Two Max accounts and one Ultra, one quota reading every 3 h, each a tick of the weekly window that follows a known
// weight: 2 points per weighted Mtok on a Max week, 1.5 on an Ultra week (3 in Max weeks).
describePg('week weights (Postgres)', () => {
  const db = migratedDb()
  const HOUR = 3_600_000
  const T0 = Date.parse('2026-12-01T00:30:00Z')
  const OFFERS = [
    { from: new Date('2026-12-03T00:00:00Z'), to: new Date('2026-12-05T00:00:00Z'), factor: 0.5 },
    { from: new Date('2026-12-09T00:00:00Z'), to: new Date('2026-12-12T00:00:00Z'), factor: 0.5 },
  ]
  const TRUE = { a: 2, b: 2, u: 1.5 } as const
  let seq = 0

  const record = async (account: string, at: string, mtok: number, session?: number) => {
    const sql = await db.sql()
    seq += 1
    // output tokens weigh 5
    await sql`INSERT INTO usage.records (source, source_id, grain, ts, billing, account, lane, model, session_id, output_tokens)
        VALUES ('claude-code', ${`r${seq}`}, 'message', ${at}, 'max', ${account}, 'other', 'claude-sonnet-5-5',
                ${session ?? null}, ${Math.round((mtok * 1e6) / 5)})`
  }

  beforeAll(async () => {
    const sql = await db.reset()
    await sql`INSERT INTO usage.account_plans (account, kind) VALUES ('a', 'max'), ('b', 'max'), ('u', 'ultra')`
    for (const account of ['a', 'b', 'u'] as const) {
      // every reading ends a window of its own, so its points are the whole reading
      const reading = (at: number, pct: number) =>
        sql`INSERT INTO usage.quota_samples (account, sampled_at, machine, seven_day_pct, seven_day_resets_at)
            VALUES (${account}, ${new Date(at).toISOString()}, 'mini', ${pct}, ${new Date(at + 60_000).toISOString()})`
      await reading(T0 - 3 * HOUR, 0)
      for (let n = 0; n < 60; n++) {
        const at = T0 + n * 3 * HOUR
        const normal = n % 2 === 0 ? 2 : 4
        const factor = OFFERS.some((o) => at > o.from.getTime() && at <= o.to.getTime()) ? 0.5 : 1
        await record(account, new Date(at - HOUR).toISOString(), normal / TRUE[account])
        await reading(at, normal * factor)
      }
    }
  })

  const run = async (now: string) =>
    storeWeekWeights(await db.sql(), { now: new Date(now), offers: OFFERS, resamples: 200 })

  test('one weight per plan in Max weeks, at the normal rate across an offer', async () => {
    const stored = await run('2026-12-10T00:00:00Z')
    const by = Object.fromEntries(stored.map((w) => [w.accountKind, w]))
    expect(by.max?.pctPerMtok).toBeCloseTo(2, 1)
    expect(by.ultra?.pctPerMtok).toBeCloseTo(3, 1)
    expect(by.max?.rough).toBe(false)
  })

  test('two stores at once leave one open row per plan and family', async () => {
    const sql = await db.sql()
    await sql`DELETE FROM usage.week_weights`
    const sql2 = await db.sql()
    const store = () => storeWeekWeights(sql2, { offers: OFFERS, resamples: 200, days: 3650 })
    await Promise.all([store(), store()])
    const open =
      await sql`SELECT account_kind FROM usage.week_weights WHERE valid_to IS NULL ORDER BY 1`
    expect(open.map((r: { account_kind: string }) => r.account_kind)).toEqual(['max', 'ultra'])
    await sql`DELETE FROM usage.week_weights`
    await run('2026-12-10T00:00:00Z')
  })

  test('a plan without a week size fails the store', async () => {
    const sql = await db.sql()
    await sql`INSERT INTO usage.account_plans (account, kind) VALUES ('z', 'max20x')`
    await expect(run('2026-12-10T00:00:00Z')).rejects.toThrow('no week size for plan max20x')
    await sql`DELETE FROM usage.account_plans WHERE account = 'z'`
  })

  test('a border inside a session day, a missing weight and the offer factor', async () => {
    const sql = await db.sql()
    // the next fit closes the row before it, inside 2026-12-10
    await sql`UPDATE usage.week_weights SET pct_per_mtok = CASE account_kind WHEN 'max' THEN 2 ELSE 3 END`
    await run('2026-12-10T12:00:00Z')
    await sql`UPDATE usage.week_weights SET pct_per_mtok = 4 WHERE account_kind = 'max' AND valid_to IS NULL`
    const [s] =
      await sql`INSERT INTO usage.sessions (source, source_session_id, account, lane) VALUES ('claude-code', 's1', 'a', 'other') RETURNING id`
    await record('a', '2026-12-10T11:00:00Z', 1, s.id) // old weight 2, inside the offer
    await record('a', '2026-12-10T13:00:00Z', 1, s.id) // new weight 4, inside the offer
    await record('a', '2026-12-20T10:00:00Z', 1, s.id) // after the offer
    await record('a', '2026-09-01T10:00:00Z', 1, s.id) // before any weight
    await record('nobody', '2026-12-20T10:00:00Z', 1, s.id) // no plan

    const rows = await sql`
      SELECT account, day::text AS day, week_pct::float8 AS pct, week_pct_normal::float8 AS normal
      FROM usage.session_week_share WHERE session_id = ${s.id} ORDER BY day, account`
    expect(rows).toEqual([
      { account: 'a', day: '2026-09-01', pct: null, normal: null },
      { account: 'a', day: '2026-12-10', pct: 3, normal: 6 },
      { account: 'a', day: '2026-12-20', pct: 4, normal: 4 },
      { account: 'nobody', day: '2026-12-20', pct: null, normal: null },
    ])
  })
})
