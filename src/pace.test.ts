import type { SQL } from 'bun'
import { beforeEach, expect, test } from 'bun:test'
import { addDays } from '../tools/iu-portal/latest.ts'
import { paceWarnings } from './pace.ts'
import { migratedDb } from './pg/fixture.ts'
import { saveState } from './pg/state.ts'
import { describePg } from './pg/testing.ts'

const NOW = Date.parse('2026-12-08T00:00:00Z')
const TODAY = '2026-12-08'

const pg = migratedDb()
let db: SQL

beforeEach(async () => {
  db = await pg.reset()
})

async function cycle(
  account: string,
  start: string,
  end: string,
  grant: number,
  metered: number,
): Promise<void> {
  await db`INSERT INTO usage.credit_cycles (account, cycle_start, cycle_end, grant_usd, metered_usd)
           VALUES (${account}, ${`${start}T00:00:00Z`}::timestamptz, ${`${end}T00:00:00Z`}::timestamptz, ${grant}, ${metered})`
}

/** A stored portal report of the personal key: the same spend on each of the last 7 days. */
async function portalBurn(usdPerDay: number): Promise<void> {
  for (let i = 0; i < 7; i++)
    await db`INSERT INTO usage.iu_portal_cost (iu_key, day, label, "row", cost_usd, fetched_at)
             VALUES ('personal', ${addDays(TODAY, -i)}::date, 'Some Model', 1, ${usdPerDay}, ${new Date(NOW).toISOString()}::timestamptz)`
  await saveState(db, 'iu-portal', {
    cursor: JSON.stringify({ lastOk: NOW, lastAttempt: NOW, lastCode: 0, lastDay: TODAY }),
    status: 'ok',
  })
}

async function platformCost(account: string, daysBack: number, usd: number): Promise<void> {
  await db`INSERT INTO usage.platform_cost (account, day, model, api_key_id, cost_usd, refreshed_at)
           VALUES (${account}, ${addDays(TODAY, -daysBack)}::date, 'claude-sonnet-5-5', 'k', ${usd}, ${new Date(NOW).toISOString()}::timestamptz)`
}

/** Admin API cost of one account: the same spend on each of the 7 days before today. */
async function platformBurn(account: string, usdPerDay: number): Promise<void> {
  for (let i = 1; i <= 7; i++) await platformCost(account, i, usdPerDay)
}

describePg('paceWarnings', () => {
  test('a credit cycle whose last 7 days burn past its grant warns', async () => {
    await cycle('iu', '2026-11-21', '2026-12-21', 200, 150)
    await platformBurn('iu', 5)
    expect(await paceWarnings(db, { now: NOW })).toEqual([
      'pace: credit iu $150.00 of $200.00, on pace for $215.00',
    ])
  })

  test('spend of today and of the eighth day back does not change the credit pace', async () => {
    await cycle('iu', '2026-11-21', '2026-12-21', 200, 150)
    await platformBurn('iu', 5)
    await platformCost('iu', 0, 1000)
    await platformCost('iu', 8, 1000)
    expect(await paceWarnings(db, { now: NOW })).toEqual([
      'pace: credit iu $150.00 of $200.00, on pace for $215.00',
    ])
  })

  test('a credit cycle whose spend stopped projects to what it spent and does not warn', async () => {
    await cycle('iu', '2026-11-21', '2026-12-21', 200, 195.5)
    expect(await paceWarnings(db, { now: NOW })).toEqual([])
  })

  test('a credit cycle within pace does not warn', async () => {
    await cycle('me', '2026-11-27', '2026-12-27', 100, 25.4)
    expect(await paceWarnings(db, { now: NOW })).toEqual([])
  })

  test('a cycle 2 days old never warns', async () => {
    await cycle('iu', '2026-12-06', '2027-01-05', 200, 190)
    expect(await paceWarnings(db, { now: NOW })).toEqual([])
  })

  test('an IU key whose 7 day burn exceeds the limit over 30 days warns', async () => {
    await portalBurn(21.7)
    expect(await paceWarnings(db, { now: NOW })).toEqual([
      'pace: IU key personal $151.90 of $500.00, on pace for $651.00',
    ])
  })

  test('an IU key burning within its limit does not warn', async () => {
    await portalBurn(10)
    expect(await paceWarnings(db, { now: NOW })).toEqual([])
  })
})
