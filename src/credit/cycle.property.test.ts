import { expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { cycleOf } from './cycle.ts'

const DAY_MS = 86_400_000
// 2026-01-01 through 2028-12-31: a non-leap, a leap and a non-leap year.
const FIRST_DAY = Date.UTC(2026, 0, 1)
const DAYS = 365 + 366 + 365

// A generated day of the range, at its first instant (the expiry itself) or at a generated time within it.
const instant = fc
  .tuple(
    fc.integer({ min: 0, max: DAYS - 1 }),
    fc.oneof(fc.constant(0), fc.integer({ min: 0, max: DAY_MS - 1 })),
  )
  .map(([day, ms]) => new Date(FIRST_DAY + day * DAY_MS + ms))

test('for cycleDay 1-31 and sampled instants of 2026-2028, start <= now < end', async () => {
  await fc.assert(
    fc.property(fc.integer({ min: 1, max: 31 }), instant, (cycleDay, now) => {
      const { start, end } = cycleOf(cycleDay, now)
      expect(start.getTime()).toBeLessThanOrEqual(now.getTime())
      expect(now.getTime()).toBeLessThan(end.getTime())
    }),
    { numRuns: 10_000 },
  )
})
