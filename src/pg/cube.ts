import type { SQL } from 'bun'

/**
 * Sums the hours a write touched since the last run into usage.records_hourly (migration 0034). Readers of
 * usage.records_cube never see an old figure in between: an hour still marked is summed live, so this only keeps them fast.
 */
export async function refreshCube(sql: SQL): Promise<{ hours: number }> {
  const [{ hours }] = await sql`SELECT usage.refresh_hourly() AS hours`
  return { hours: Number(hours) }
}
