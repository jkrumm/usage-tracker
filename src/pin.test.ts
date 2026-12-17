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

interface Stat {
  type: 'stat'
  title: string
  items: Array<{
    label: string
    value: number
    unit: string
    tone: string
    meter: number
    hint?: string
    time?: string
    timeLabel?: string
  }>
}

function stats(readings: Reading[], now = NOW): Stat[] {
  const body = buildPinBody({ readings, weekly: noWeekly, now })
  return (body?.content.blocks ?? []).filter((b): b is Stat => (b as Stat).type === 'stat')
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

  test('each window carries its own tone, meter, unit and reset time', () => {
    const [stat] = stats([reading('me', { fiveHourPct: 91, sevenDayPct: 70 })])
    expect(stat!.title).toBe('me')
    expect(stat!.items).toEqual([
      {
        label: '5-hour window',
        value: 91,
        unit: '%',
        tone: 'danger',
        meter: 0.91,
        time: new Date(NOW + 3 * HOUR).toISOString(),
        timeLabel: 'resets',
      },
      {
        label: 'Weekly window',
        value: 70,
        unit: '%',
        tone: 'warning',
        meter: 0.7,
        time: new Date(NOW + 48 * HOUR).toISOString(),
        timeLabel: 'resets',
      },
    ])
  })

  test('a reset time that has passed is left out', () => {
    const [stat] = stats([reading('me', { fiveHourResetsAt: new Date(NOW - MIN) })])
    expect(stat!.items[0]).not.toHaveProperty('time')
    expect(stat!.items[1]).toHaveProperty('time')
  })
})

describe('a missing 5-hour window', () => {
  test('the account shows the week alone', () => {
    const [stat] = stats([reading('iu', { fiveHourPct: null, fiveHourResetsAt: null })])
    expect(stat!.items.map((i) => i.label)).toEqual(['Weekly window'])
  })

  test('an account with no reading at all is left out, and no readings is no pin', () => {
    const empty = reading('gone', { fiveHourPct: null, sevenDayPct: null })
    expect(stats([empty, reading('me')]).map((s) => s.title)).toEqual(['me'])
    expect(buildPinBody({ readings: [empty], weekly: noWeekly, now: NOW })).toBeNull()
  })
})

describe('a stale reading', () => {
  test('older than 30 minutes says so on both windows; a fresh one says nothing', () => {
    const [old, fresh] = stats([
      reading('a', { sampledAt: new Date(NOW - 31 * MIN) }),
      reading('b', { sampledAt: new Date(NOW - 30 * MIN) }),
    ])
    expect(old!.items.map((i) => i.hint)).toEqual(['reading 31 min old', 'reading 31 min old'])
    expect(fresh!.items.every((i) => i.hint === undefined)).toBe(true)
  })

  test('hours past two', () => {
    const [stat] = stats([reading('a', { sampledAt: new Date(NOW - 5 * HOUR) })])
    expect(stat!.items[0]!.hint).toBe('reading 5 h old')
  })
})

describe('the card', () => {
  const body = buildPinBody({
    readings: [
      reading('me', { fiveHourPct: 95, sevenDayPct: 30 }),
      reading('iu', { fiveHourPct: null, sevenDayPct: 12 }),
      reading('me2', { fiveHourPct: 5, sevenDayPct: 55 }),
    ],
    weekly: {
      x: ['12-16 18h', '12-17 00h'],
      series: [
        { name: 'iu', values: [10, 12] },
        { name: 'me', values: [null, null] },
        { name: 'me2', values: [50, null] },
      ],
    },
    now: NOW,
  })!

  test('the summary names the account with the most room, by its tightest window', () => {
    expect(body.summary).toBe('iu has the most room: 12 % of its tightest window used')
    expect(body.tone).toBe('success')
  })

  test('title, sender, staleness and limits Iris enforces', () => {
    expect(body.title).toBe('Claude usage')
    expect(body.from).toBe('usage-tracker')
    expect(body.staleAfter).toBe(2700)
    expect(body.summary.length).toBeLessThanOrEqual(120)
    expect(body.title.length).toBeLessThanOrEqual(60)
  })

  test('one stat block per account in id order, then a line chart of the weekly percent without empty series', () => {
    const blocks = body.content.blocks as Array<{
      type: string
      title?: string
      series?: unknown[]
    }>
    expect(blocks.map((b) => b.type)).toEqual(['stat', 'stat', 'stat', 'chart'])
    expect(blocks.slice(0, 3).map((b) => b.title)).toEqual(['iu', 'me', 'me2'])
    expect(blocks[3]).toMatchObject({ kind: 'line', unit: '%', x: ['12-16 18h', '12-17 00h'] })
    expect(blocks[3]!.series).toEqual([
      { name: 'iu', values: [10, 12] },
      { name: 'me2', values: [50, null] },
    ])
  })

  test('no chart when no weekly sample exists', () => {
    const plain = buildPinBody({ readings: [reading('me')], weekly: noWeekly, now: NOW })!
    expect((plain.content.blocks as Array<{ type: string }>).map((b) => b.type)).toEqual(['stat'])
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
    expect(weekly.x.at(-1)).toBe('12-17 12h')
    expect(weekly.x[0]).toBe('12-10 18h')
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
    expect(body?.summary).toBe('me has the most room: 80 % of its tightest window used')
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
