import type { CostReport, PortalDocument } from './parse.ts'

/** Three days of a daily /api/checkCosts answer: two paid models, zero-cost models listed too, two clients on one day. */
export const apiDaily: CostReport = {
  granularity: 'day',
  total_cost: 12.5,
  cost_centers: [
    {
      cost_center: 'CC00000',
      periods: [
        {
          period: '2026-10-24',
          clients: [
            {
              models: [
                { model_name: 'claude-haiku-5-5-eu', cost: 1.5 },
                { model_name: 'gpt-5.6-terra', cost: 2 },
                { model_name: 'claude-fable-5', cost: 0 },
              ],
            },
          ],
        },
        {
          period: '2026-10-25',
          clients: [{ models: [{ model_name: 'gpt-5.6-terra', cost: 3 }] }],
        },
        {
          period: '2026-10-26',
          clients: [
            { models: [{ model_name: 'claude-haiku-5-5-eu', cost: 3 }] },
            {
              models: [
                { model_name: 'claude-haiku-5-5-eu', cost: 1 },
                { model_name: 'gpt-5.6-terra', cost: 2 },
              ],
            },
          ],
        },
      ],
    },
  ],
}

/** A 31-day report ending 2026-10-26: $1/day on one model, an extra $10 on the last day on another. */
export function monthDoc(): PortalDocument {
  const periods: string[] = []
  const base = new Date('2026-09-26T00:00:00Z')
  for (let i = 0; i < 31; i++) {
    const d = new Date(base)
    d.setUTCDate(base.getUTCDate() + i)
    periods.push(d.toISOString().slice(0, 10))
  }
  return {
    fetched_at: '2026-10-26T07:00:00.000Z',
    cost_center: 'CC00000',
    total_usd: 41,
    granularity: 'daily',
    periods,
    rows: [
      {
        label: 'Claude Haiku 5 5 Eu',
        row: 1,
        cells: Object.fromEntries(periods.map((p) => [p, 1])),
      },
      { label: 'Gpt 5.6 Terra', row: 2, cells: { '2026-10-26': 10 } },
    ],
  }
}
