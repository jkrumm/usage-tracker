import type { SQL } from 'bun'
import { buildBudget } from './budget.ts'
import { IU_KEYS } from './iu-keys.ts'

// Spend pace (docs/usage-schema.md §Spend pace): linear projections against the limits we spend toward.
// Warnings only: `health` prints them and keeps its exit code.

const DAY_MS = 86_400_000
const MIN_CYCLE_DAYS = 3
const KEY_WINDOW_DAYS = 30

interface OpenCycle {
  account: string
  startMs: number
  endMs: number
  grant: number
  metered: number
}

const line = (what: string, spent: number, limit: number, projection: number) =>
  `pace: ${what} $${spent.toFixed(2)} of $${limit.toFixed(2)}, on pace for $${projection.toFixed(2)}`

export async function paceWarnings(sql: SQL, { now }: { now: number }): Promise<string[]> {
  const warnings: string[] = []

  const cycles = (await sql`
    SELECT account,
           (extract(epoch FROM cycle_start) * 1000)::float8 AS "startMs",
           (extract(epoch FROM cycle_end) * 1000)::float8 AS "endMs",
           grant_usd::float8 AS grant, metered_usd::float8 AS metered
    FROM usage.credit_cycles
    WHERE closed_at IS NULL AND cycle_end > ${new Date(now).toISOString()}::timestamptz
    ORDER BY account, cycle_start`) as OpenCycle[]
  for (const c of cycles) {
    const elapsed = (now - c.startMs) / DAY_MS
    if (elapsed < MIN_CYCLE_DAYS) continue
    const projection = (c.metered / elapsed) * ((c.endMs - c.startMs) / DAY_MS)
    if (projection > c.grant)
      warnings.push(line(`credit ${c.account}`, c.metered, c.grant, projection))
  }

  for (const key of IU_KEYS) {
    const budget = await buildBudget(sql, now, key.id)
    if (!budget) continue
    const projection = budget.burn7 * KEY_WINDOW_DAYS
    if (projection > budget.limitUsd)
      warnings.push(line(`IU key ${key.id}`, budget.rolling30, budget.limitUsd, projection))
  }

  return warnings
}
