import type { SQL } from 'bun'
import { beforeEach, describe, expect, test } from 'bun:test'
import { runIngest } from './ingest.ts'
import { migratedDb } from './pg/fixture.ts'
import { describePg } from './pg/testing.ts'
import {
  buildPin,
  buildPinBody,
  loadReadings,
  loadWeeklySeries,
  PIN_KEY,
  putPin,
  toneFor,
  type Reading,
  type WeeklySeries,
} from './pin.ts'

const NOW = Date.parse('2026-12-17T12:00:00.000Z')
const MIN = 60_000
const HOUR = 60 * MIN

const reading = (account: string, over: Partial<Reading> = {}): Reading => ({
  account,
  sampledAt: new Date(NOW - 2 * MIN),
  fiveHourPct: 20,
  sevenDayPct: 40,
  fiveHourResetsAt: new Date(NOW + 3 * HOUR),
  sevenDayResetsAt: new Date(NOW + 48 * HOUR),
  ...over,
})

const noWeekly: WeeklySeries = { x: [], series: [] }

interface Meters {
  type: 'meters'
  columns?: string[]
  rows: Array<{
    label: string
    tone: string
    cells: Array<{ value?: number; text: string }>
    note?: string
    time?: string
  }>
}

const bodyOf = (readings: Reading[], weekly: WeeklySeries = noWeekly, now = NOW) =>
  buildPinBody({ readings, weekly, now })!

function meters(readings: Reading[], now = NOW): Meters {
  const blocks = bodyOf(readings, noWeekly, now).content.blocks as Array<{ type: string }>
  return blocks.find((b): b is Meters => b.type === 'meters')!
}

describe('thresholds', () => {
  test('success under 70, warning from 70, danger from 90', () => {
    expect([0, 69, 70, 89, 90, 100].map(toneFor)).toEqual([
      'success',
      'success',
      'warning',
      'warning',
      'danger',
      'danger',
    ])
  })
})

describe('one row per account', () => {
  test('one account is one row with its two meters and the reset of its tighter window', () => {
    const block = meters([reading('me', { fiveHourPct: 91, sevenDayPct: 70 })])
    expect(block.columns).toEqual(['5 Stunden', 'Woche', 'Frei in'])
    expect(block.rows).toEqual([
      {
        label: 'me',
        tone: 'danger',
        cells: [
          { value: 0.91, text: '91 %' },
          { value: 0.7, text: '70 %' },
        ],
        time: new Date(NOW + 3 * HOUR).toISOString(),
      },
    ])
  })

  test('three accounts, one row each, in id order', () => {
    const block = meters([reading('me2'), reading('iu'), reading('me')])
    expect(block.rows.map((r) => r.label)).toEqual(['iu', 'me', 'me2'])
  })

  test('five accounts, one row each with two cells', () => {
    const block = meters(['e', 'b', 'd', 'a', 'c'].map((name) => reading(name)))
    expect(block.rows.map((r) => r.label)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(block.rows.every((r) => r.cells.length === 2)).toBe(true)
  })
})

describe('the meters', () => {
  test('a row takes the tone and the reset time of its tighter window', () => {
    const [fiveTight, weekTight] = meters([
      reading('a', { fiveHourPct: 91, sevenDayPct: 70 }),
      reading('b', { fiveHourPct: 10, sevenDayPct: 70 }),
    ]).rows
    expect(fiveTight).toMatchObject({
      tone: 'danger',
      time: new Date(NOW + 3 * HOUR).toISOString(),
    })
    expect(weekTight).toMatchObject({
      tone: 'warning',
      time: new Date(NOW + 48 * HOUR).toISOString(),
    })
  })

  test('a reset time that has passed is left out, and the time column goes when no row has one', () => {
    const block = meters([
      reading('me', { fiveHourPct: 91, sevenDayPct: 70, fiveHourResetsAt: new Date(NOW - MIN) }),
    ])
    expect(block.rows[0]).not.toHaveProperty('time')
    expect(block.columns).toEqual(['5 Stunden', 'Woche'])
  })

  test('a row without a time sits beside a timed row under the same head', () => {
    const block = meters([
      reading('a', { fiveHourPct: 91, sevenDayPct: 70, fiveHourResetsAt: new Date(NOW - MIN) }),
      reading('b'),
    ])
    expect(block.columns).toEqual(['5 Stunden', 'Woche', 'Frei in'])
    expect(block.rows.map((r) => r.cells.length)).toEqual([2, 2])
    expect(block.rows[0]).not.toHaveProperty('time')
  })
})

describe('a missing window', () => {
  test('no 5-hour window: its cell says so and the week decides the row', () => {
    const [row] = meters([
      reading('iu', { fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: 12 }),
    ]).rows
    expect(row).toEqual({
      label: 'iu',
      tone: 'success',
      cells: [{ text: 'kein 5-Std.-Limit' }, { value: 0.12, text: '12 %' }],
      time: new Date(NOW + 48 * HOUR).toISOString(),
    })
  })

  test('no weekly window: its cell says so and the 5 hours decide the row', () => {
    const [row] = meters([
      reading('me', { fiveHourPct: 40, sevenDayPct: null, sevenDayResetsAt: null }),
    ]).rows
    expect(row!.cells).toEqual([{ value: 0.4, text: '40 %' }, { text: 'kein Wochenlimit' }])
  })

  test('an account with no reading at all is left out, and no readings is no pin', () => {
    const empty = reading('gone', { fiveHourPct: null, sevenDayPct: null })
    expect(meters([empty, reading('me')]).rows.map((r) => r.label)).toEqual(['me'])
    expect(buildPinBody({ readings: [empty], weekly: noWeekly, now: NOW })).toBeNull()
  })
})

describe('a stale reading', () => {
  test('older than 30 minutes is noted; a fresh one is not', () => {
    const block = meters([
      reading('a', { sampledAt: new Date(NOW - 31 * MIN) }),
      reading('b', { sampledAt: new Date(NOW - 30 * MIN) }),
    ])
    expect(block.rows[0]!.note).toBe('vor 31 min gemessen')
    expect(block.rows[1]).not.toHaveProperty('note')
  })

  test('hours past two', () => {
    const [row] = meters([reading('a', { sampledAt: new Date(NOW - 5 * HOUR) })]).rows
    expect(row!.note).toBe('vor 5 h gemessen')
  })
})

describe('the card', () => {
  const body = bodyOf(
    [
      reading('me', { fiveHourPct: 95, sevenDayPct: 30 }),
      reading('iu', { fiveHourPct: null, sevenDayPct: 12 }),
      reading('me2', { fiveHourPct: 5, sevenDayPct: 55 }),
    ],
    {
      x: ['2026-12-16T18:00:00.000Z', '2026-12-17T00:00:00.000Z'],
      series: [
        { name: 'iu', values: [10, 12] },
        { name: 'me', values: [null, 80] },
        { name: 'me2', values: [50, null] },
      ],
    },
  )

  test('the summary names the account with the most room, by its tightest window', () => {
    expect(body.summary).toBe('iu hat am meisten Luft')
    expect(body.tone).toBe('success')
  })

  test('title, sender, staleness and limits Iris enforces', () => {
    expect(body.title).toBe('Claude-Nutzung')
    expect(body.from).toBe('usage-tracker')
    expect(body.staleAfter).toBe(2700)
    expect(body.summary.length).toBeLessThanOrEqual(120)
    expect(body.title.length).toBeLessThanOrEqual(60)
  })

  test('one meters block, then a time-axis line chart whose series take their row tone, in row order', () => {
    const blocks = body.content.blocks as Array<Record<string, unknown>>
    expect(blocks.map((b) => b.type)).toEqual(['meters', 'chart'])
    expect(blocks[1]).toEqual({
      type: 'chart',
      kind: 'line',
      xKind: 'time',
      unit: '%',
      x: ['2026-12-16T18:00:00.000Z', '2026-12-17T00:00:00.000Z'],
      series: [
        { name: 'iu', tone: 'success', values: [10, 12] },
        { name: 'me', tone: 'danger', values: [null, 80] },
        { name: 'me2', tone: 'success', values: [50, null] },
      ],
    })
  })

  test('no chart when no weekly sample exists', () => {
    const plain = bodyOf([reading('me')])
    expect((plain.content.blocks as Array<{ type: string }>).map((b) => b.type)).toEqual(['meters'])
  })

  test('the card never names an e-mail address', () => {
    expect(JSON.stringify(body)).not.toMatch(/@/)
  })
})

describePg('pin (Postgres)', () => {
  const db = migratedDb()
  let sql: SQL

  const sample = (
    account: string,
    at: number,
    five: number | null,
    seven: number | null,
    resets: number | null = NOW + 3 * HOUR,
  ) =>
    sql`
    INSERT INTO usage.quota_samples (account, sampled_at, machine, five_hour_pct, seven_day_pct, five_hour_resets_at)
    VALUES (${account}, ${new Date(at).toISOString()}::timestamptz, 'm', ${five}, ${seven},
            ${resets === null ? null : new Date(resets).toISOString()}::timestamptz)`

  beforeEach(async () => {
    sql = await db.reset()
  })

  test('the newest sample of each account that is still sampled', async () => {
    await sample('me', NOW - 3 * HOUR, 10, 20)
    await sample('me', NOW - 5 * MIN, 30, 25)
    await sample('iu', NOW - 5 * MIN, null, 7, null)
    await sample('iu', NOW - MIN, null, null, null) // a failed read holds no percentage
    await sample('old', NOW - 30 * HOUR, 90, 90)
    const readings = await loadReadings(sql, NOW)
    expect(readings.map((r) => [r.account, r.fiveHourPct, r.sevenDayPct])).toEqual([
      ['iu', null, 7],
      ['me', 30, 25],
    ])
    expect(readings[0]!.fiveHourResetsAt).toBeNull()
    expect(readings[1]!.sampledAt.getTime()).toBe(NOW - 5 * MIN)
  })

  test('the weekly series: 28 six-hour buckets ending now, the last value of a bucket, null where empty', async () => {
    await sample('me', NOW - 7 * 24 * HOUR - HOUR, 1, 1) // before the first bucket
    await sample('me', NOW - 2 * HOUR, 5, 40) // 10:00, in the 06:00 bucket
    await sample('me', NOW - HOUR, 5, 44) // 11:00, same bucket, later
    await sample('me', NOW - 20 * HOUR, 5, 30) // 16:00 the day before
    const weekly = await loadWeeklySeries(sql, ['me'], NOW)
    expect(weekly.x).toHaveLength(28)
    expect(weekly.x.at(-1)).toBe('2026-12-17T12:00:00.000Z')
    expect(weekly.x[0]).toBe('2026-12-10T18:00:00.000Z')
    const values = weekly.series[0]!.values
    expect(values).toHaveLength(28)
    expect(values.at(-2)).toBe(44)
    expect(values.at(-1)).toBeNull()
    expect(values.at(-5)).toBe(30) // the 12:00 bucket of 12-16
    expect(values.filter((v) => v !== null)).toHaveLength(2)
  })

  test('the built pin reads the table', async () => {
    await sample('me', NOW - MIN, 80, 60)
    const body = await buildPin(sql, NOW)
    expect(body?.summary).toBe('me hat am meisten Luft')
    expect(body?.tone).toBe('warning')
    expect(await buildPin(await db.reset(), NOW)).toBeNull()
  })

  const secrets = async (ref: string) =>
    ref.endsWith('notify-url') ? 'https://iris.example/' : 'tok-123'

  describe('putPin', () => {
    test('PUTs the body to /v1/pins/claude-usage with the bearer token', async () => {
      await sample('me', NOW - MIN, 20, 40)
      const calls: Array<{ url: string; init: RequestInit }> = []
      const outcome = await putPin(sql, {
        now: () => NOW,
        secret: secrets,
        fetch: async (url, init) => {
          calls.push({ url, init })
          return new Response('{}', { status: 201 })
        },
      })
      expect(outcome).toBe('put')
      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe('https://iris.example/v1/pins/' + PIN_KEY)
      expect(calls[0]!.init.method).toBe('PUT')
      expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer tok-123' })
      expect(JSON.parse(String(calls[0]!.init.body))).toEqual(await buildPin(sql, NOW))
    })

    test('without a reading nothing is read or sent', async () => {
      const never = async (): Promise<never> => {
        throw new Error('must not be called')
      }
      expect(await putPin(sql, { now: () => NOW, secret: never, fetch: never })).toBe('skipped')
    })

    test('Iris down: a refused connection and an error answer both throw', async () => {
      await sample('me', NOW - MIN, 20, 40)
      await expect(
        putPin(sql, {
          now: () => NOW,
          secret: secrets,
          fetch: async () => {
            throw new Error('connect ECONNREFUSED')
          },
        }),
      ).rejects.toThrow('ECONNREFUSED')
      await expect(
        putPin(sql, {
          now: () => NOW,
          secret: secrets,
          fetch: async () => new Response('{"error":"content.blocks.0: bad"}', { status: 400 }),
        }),
      ).rejects.toThrow('iris answered 400: {"error":"content.blocks.0: bad"}')
    })

    test('an unresolvable secret throws before any request', async () => {
      await sample('me', NOW - MIN, 20, 40)
      let sent = false
      await expect(
        putPin(sql, {
          now: () => NOW,
          secret: async () => {
            throw new Error('secrets-run read failed')
          },
          fetch: async () => {
            sent = true
            return new Response('{}')
          },
        }),
      ).rejects.toThrow('secrets-run read failed')
      expect(sent).toBe(false)
    })
  })

  describe('ingest', () => {
    const quiet = { collectors: [], accounts: false, portal: false, credit: false, repair: false }

    test('Iris down never fails the run', async () => {
      await sample('me', Date.now() - MIN, 20, 40)
      const summary = await runIngest(sql, {
        ...quiet,
        pin: {
          secret: secrets,
          fetch: async () => {
            throw new Error('connect ECONNREFUSED')
          },
        },
      })
      expect(summary.pin).toBeNull()
    })

    test('the pin goes out last and its outcome is on the summary', async () => {
      await sample('me', Date.now() - MIN, 20, 40)
      let puts = 0
      const summary = await runIngest(sql, {
        ...quiet,
        pin: {
          secret: secrets,
          fetch: async () => {
            puts += 1
            return new Response('{}', { status: 200 })
          },
        },
      })
      expect(summary.pin).toBe('put')
      expect(puts).toBe(1)
      expect((await runIngest(sql, quiet)).pin).toBeNull()
    })
  })
})
