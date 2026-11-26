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
/** DNS, TLS, connection or timeout: the request never got an answer. */
export class PortalUnreachable extends Error {}

/** Daily: the API's default 30 days. Monthly: this month and the two whole months before it. */
export function costsQuery(granularity: Granularity, now: Date): string {
  if (granularity === 'daily') return '?granularity=day'
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1))
  const day = (d: Date) => d.toISOString().slice(0, 10)
  return `?from=${day(from)}&to=${day(now)}&granularity=month`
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
  try {
    res = await (opts.fetch ?? fetch)(COSTS_URL + costsQuery(granularity, now), {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    throw new PortalUnreachable(
      `portal unreachable: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const body = await res.text()
  if (res.status === 401 || res.status === 403)
    throw new KeyRejected(`portal rejected the key (HTTP ${res.status})`)
  if (!res.ok) throw new Error(`portal answered HTTP ${res.status}: ${body.slice(0, 200)}`)
  return toDocument(JSON.parse(body) as CostReport, granularity, now)
}
