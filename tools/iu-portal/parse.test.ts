import { describe, expect, test } from 'bun:test'
import { apiDaily } from './fixture.ts'
import { normalizePeriod, toDocument } from './parse.ts'

describe('toDocument', () => {
  test('one row per model, summed over clients, zero cells dropped, rows in label order', () => {
    const doc = toDocument(apiDaily, 'daily', new Date('2026-10-26T07:00:00Z'))
    expect(doc).toEqual({
      fetched_at: '2026-10-26T07:00:00.000Z',
      cost_center: 'CC00000',
      total_usd: 12.5,
      granularity: 'daily',
      periods: ['2026-10-24', '2026-10-25', '2026-10-26'],
      rows: [
        { label: 'claude-haiku-5-5-eu', row: 0, cells: { '2026-10-24': 1.5, '2026-10-26': 4 } },
        {
          label: 'gpt-5.6-terra',
          row: 1,
          cells: { '2026-10-24': 2, '2026-10-25': 3, '2026-10-26': 2 },
        },
      ],
    })
  })

  test('a monthly report normalizes MMYYYY periods', () => {
    const doc = toDocument(
      {
        granularity: 'month',
        total_cost: 5,
        cost_centers: [
          {
            cost_center: 'CC00000',
            periods: [
              { period: '102026', clients: [{ models: [{ model_name: 'sonar', cost: 5 }] }] },
            ],
          },
        ],
      },
      'monthly',
    )
    expect(doc.periods).toEqual(['2026-10'])
    expect(doc.rows).toEqual([{ label: 'sonar', row: 0, cells: { '2026-10': 5 } }])
  })

  test('the wrong granularity, an error body or costs off the total are rejected', () => {
    expect(() => toDocument(apiDaily, 'monthly')).toThrow('not a month cost report')
    expect(() => toDocument({ error: 'x' } as never, 'daily')).toThrow('not a day cost report')
    expect(() => toDocument({ ...apiDaily, total_cost: 20 }, 'daily')).toThrow('do not add up')
  })

  test('an empty report is an empty document, not an error', () => {
    const doc = toDocument({ granularity: 'day', total_cost: 0, cost_centers: [] }, 'daily')
    expect(doc).toMatchObject({ periods: [], rows: [], cost_center: null })
  })
})

describe('normalizePeriod', () => {
  test('daily stays, monthly MMYYYY becomes YYYY-MM, anything else throws', () => {
    expect(normalizePeriod('2026-10-26', 'daily')).toBe('2026-10-26')
    expect(normalizePeriod('102026', 'monthly')).toBe('2026-10')
    expect(() => normalizePeriod('Oct 2026', 'monthly')).toThrow()
    expect(() => normalizePeriod('102026', 'daily')).toThrow()
  })
})
