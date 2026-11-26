// Pure assembly of the portal API's cost report (GET /api/checkCosts) into the
// document the collector stores and latest.ts summarizes. Everything that can be
// wrong about the response is checked here, where it is testable without the network.

export type Granularity = 'daily' | 'monthly'

export interface PortalDocument {
  fetched_at: string
  cost_center: string | null
  total_usd: number
  granularity: Granularity
  /** Normalized: `YYYY-MM-DD` (daily) or `YYYY-MM` (monthly). */
  periods: string[]
  rows: Array<{ label: string; row: number; cells: Record<string, number> }>
}

/** The parts of the API response we read. Every model the key may call is listed, most at cost 0. */
export interface CostReport {
  granularity: string
  total_cost: number
  cost_centers: Array<{
    cost_center: string
    periods: Array<{
      period: string
      clients: Array<{ models: Array<{ model_name: string; cost: number }> }>
    }>
  }>
}

const DAILY = /^\d{4}-\d{2}-\d{2}$/
const MONTHLY = /^(\d{2})(\d{4})$/
const API_GRANULARITY: Record<Granularity, string> = { daily: 'day', monthly: 'month' }

/** `2026-10-26` stays, `102026` becomes `2026-10`; anything else is an error. */
export function normalizePeriod(label: string, granularity: Granularity): string {
  const t = label.trim()
  if (granularity === 'daily') {
    if (!DAILY.test(t)) throw new Error(`not a daily period: "${t}"`)
    return t
  }
  const m = MONTHLY.exec(t)
  if (!m) throw new Error(`not a monthly period: "${t}"`)
  return `${m[2]}-${m[1]}`
}

const cents = (n: number) => Math.round(n * 100)

/**
 * Build the document: one row per model name (summed over cost centers and clients),
 * non-zero cells only, rows numbered in label order. Throws on a response of the wrong
 * granularity or shape, an unparseable amount, or model costs that do not add up to the
 * report's total within a cent per period.
 */
export function toDocument(
  report: CostReport,
  granularity: Granularity,
  fetchedAt = new Date(),
): PortalDocument {
  const want = API_GRANULARITY[granularity]
  if (report?.granularity !== want || !Array.isArray(report.cost_centers))
    throw new Error(`not a ${want} cost report`)
  const total = Number(report.total_cost)
  if (!Number.isFinite(total)) throw new Error('cost report has no total_cost')

  const periods = new Set<string>()
  const byLabel = new Map<string, Record<string, number>>()
  let sum = 0
  for (const center of report.cost_centers) {
    for (const p of center.periods) {
      const period = normalizePeriod(p.period, granularity)
      periods.add(period)
      for (const model of p.clients.flatMap((c) => c.models)) {
        const usd = Number(model.cost)
        if (!Number.isFinite(usd)) throw new Error(`unparseable cost for ${model.model_name}`)
        sum += usd
        if (usd === 0) continue
        const cells = byLabel.get(model.model_name) ?? {}
        cells[period] = (cells[period] ?? 0) + usd
        byLabel.set(model.model_name, cells)
      }
    }
  }
  if (Math.abs(cents(sum) - cents(total)) > Math.max(1, periods.size)) {
    throw new Error(
      `model costs $${sum.toFixed(2)} do not add up to the report total $${total.toFixed(2)}`,
    )
  }

  const labels = [...byLabel.keys()].sort()
  return {
    fetched_at: fetchedAt.toISOString(),
    cost_center: report.cost_centers.map((c) => c.cost_center).join(',') || null,
    total_usd: total,
    granularity,
    periods: [...periods].sort(),
    rows: labels.map((label, row) => ({
      label,
      row,
      cells: Object.fromEntries(
        Object.entries(byLabel.get(label)!).map(([p, usd]) => [p, cents(usd) / 100]),
      ),
    })),
  }
}
