import { type CostReport, type Granularity, type PortalDocument, toDocument } from './parse.ts'

// IU's self-service portal API: GET /api/checkCosts with the UE (API) key as bearer
// token answers the key's own cost report. No browser and no SSO session: the key is
// the credential. Accepted query: `from`, `to` (YYYY-MM-DD, inclusive) and
// `granularity` (day | week | month | none), each once; the default is the last 30 days
// (today included), daily.

export const COSTS_URL = 'https://ue-self-service.app.iu-it.org/api/checkCosts'
const REQUEST_TIMEOUT_MS = 30_000

/** 401/403: the portal does not accept the key. */
export class KeyRejected extends Error {}
/** DNS, TLS, connection or timeout: the request never got a whole answer. */
export class PortalUnreachable extends Error {}

/** Daily: 30 days before today to today, the 31 days latest.json publishes. Monthly: this month and the two before it. */
export function costsQuery(granularity: Granularity, now: Date): string {
  const [year, month, date] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()]
  const daily = granularity === 'daily'
  const from = new Date(daily ? Date.UTC(year, month, date - 30) : Date.UTC(year, month - 2, 1))
  const day = (d: Date) => d.toISOString().slice(0, 10)
  return `?from=${day(from)}&to=${day(now)}&granularity=${daily ? 'day' : 'month'}`
}

export interface FetchReportOptions {
  now?: Date
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}

export async function fetchReport(
  key: string,
  granularity: Granularity,
  opts: FetchReportOptions = {},
): Promise<PortalDocument> {
  const now = opts.now ?? new Date()
  let res: Response
  let body: string
  try {
    res = await (opts.fetch ?? fetch)(COSTS_URL + costsQuery(granularity, now), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    body = await res.text()
  } catch (err) {
    throw new PortalUnreachable(
      `portal unreachable: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (res.status === 401 || res.status === 403)
    throw new KeyRejected(`portal rejected the key (HTTP ${res.status})`)
  if (!res.ok) throw new Error(`portal answered HTTP ${res.status}: ${body.slice(0, 200)}`)
  return toDocument(JSON.parse(body) as CostReport, granularity, now)
}
