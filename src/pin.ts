import type { SQL } from 'bun'
import { log } from './log.ts'

// The "claude-usage" pin in Iris: one board with the Max windows of every enabled account, PUT after each ingest.
// Producers push, Iris never calls back (iris docs/integrations.md "Keep a pin current"). A pin never pushes a
// notification, so there is no threshold alert here; the tones only colour the card.

export const PIN_KEY = 'claude-usage'
/** Iris marks the card stale when no PUT arrives within this many seconds (three missed 900 s runs). */
export const PIN_STALE_AFTER_S = 2700
export const WARNING_FROM_PCT = 70
export const DANGER_FROM_PCT = 90
/** A reading older than this says so on its stats. */
export const STALE_READING_MS = 30 * 60_000
/** An account whose newest sample is older than this is no longer sampled (disabled), and drops off the card. */
const ACTIVE_WITHIN_MS = 24 * 3_600_000
const CHART_DAYS = 7
const BUCKET_MS = 6 * 3_600_000
const BUCKETS = (CHART_DAYS * 24 * 3_600_000) / BUCKET_MS

const IRIS_URL_REF = 'op://mini/iris/notify-url'
const IRIS_TOKEN_REF = 'op://mini/iris/agent-notify-token'
/** A hang guard on one HTTP call and on one secrets-run read, not a time budget. */
const REQUEST_TIMEOUT_MS = 30_000
const SECRET_TIMEOUT_MS = 60_000
const SUMMARY_MAX = 120

export type Tone = 'success' | 'warning' | 'danger'

/** The newest reading of one account (both windows come from one sample row). */
export interface Reading {
  account: string
  sampledAt: Date
  fiveHourPct: number | null
  sevenDayPct: number | null
  fiveHourResetsAt: Date | null
  sevenDayResetsAt: Date | null
}

/** Weekly percent per account on the chart's shared x axis: `null` where no sample fell in the bucket. */
export interface WeeklySeries {
  x: string[]
  series: Array<{ name: string; values: Array<number | null> }>
}

interface StatItem {
  label: string
  value: number
  unit: string
  tone: Tone
  meter: number
  hint?: string
  time?: string
  timeLabel?: string
}

export interface PinBody {
  title: string
  from: string
  summary: string
  tone: Tone
  content: { type: 'board'; blocks: unknown[] }
  staleAfter: number
}

export function toneFor(pct: number): Tone {
  if (pct >= DANGER_FROM_PCT) return 'danger'
  if (pct >= WARNING_FROM_PCT) return 'warning'
  return 'success'
}

function ageHint(ageMs: number): string {
  const minutes = Math.round(ageMs / 60_000)
  return minutes < 120 ? `reading ${minutes} min old` : `reading ${Math.round(minutes / 60)} h old`
}

function windowItem(args: {
  label: string
  pct: number
  resetsAt: Date | null
  hint: string | undefined
  now: number
}): StatItem {
  const item: StatItem = {
    label: args.label,
    value: args.pct,
    unit: '%',
    tone: toneFor(args.pct),
    meter: args.pct / 100,
  }
  if (args.hint) item.hint = args.hint
  // A reset time in the past belongs to a window that has rolled over since the reading: it would only mislead.
  if (args.resetsAt && args.resetsAt.getTime() > args.now) {
    item.time = args.resetsAt.toISOString()
    item.timeLabel = 'resets'
  }
  return item
}

/** The pin for these readings, or null when no account has a reading. Pure: the clock is a parameter. */
export function buildPinBody(args: {
  readings: Reading[]
  weekly: WeeklySeries
  now: number
}): PinBody | null {
  const { now } = args
  const readings = args.readings
    .filter((r) => r.fiveHourPct !== null || r.sevenDayPct !== null)
    .toSorted((a, b) => a.account.localeCompare(b.account))
  if (readings.length === 0) return null

  const blocks: unknown[] = readings.map((r) => {
    const age = now - r.sampledAt.getTime()
    const hint = age > STALE_READING_MS ? ageHint(age) : undefined
    const items: StatItem[] = []
    if (r.fiveHourPct !== null)
      items.push(
        windowItem({
          label: '5-hour window',
          pct: r.fiveHourPct,
          resetsAt: r.fiveHourResetsAt,
          hint,
          now,
        }),
      )
    if (r.sevenDayPct !== null)
      items.push(
        windowItem({
          label: 'Weekly window',
          pct: r.sevenDayPct,
          resetsAt: r.sevenDayResetsAt,
          hint,
          now,
        }),
      )
    return { type: 'stat', title: r.account, items }
  })

  const plotted = args.weekly.series.filter((s) => s.values.some((v) => v !== null))
  if (plotted.length > 0)
    blocks.push({
      type: 'chart',
      kind: 'line',
      title: `Weekly window, last ${CHART_DAYS} days`,
      x: args.weekly.x,
      series: plotted.slice(0, 8),
      unit: '%',
    })

  // The tightest window decides how much room an account has.
  const tightest = readings
    .map((r) => ({ account: r.account, used: Math.max(r.fiveHourPct ?? 0, r.sevenDayPct ?? 0) }))
    .toSorted((a, b) => a.used - b.used)[0]!
  return {
    title: 'Claude usage',
    from: 'usage-tracker',
    summary:
      `${tightest.account} has the most room: ${tightest.used} % of its tightest window used`.slice(
        0,
        SUMMARY_MAX,
      ),
    tone: toneFor(tightest.used),
    content: { type: 'board', blocks },
    staleAfter: PIN_STALE_AFTER_S,
  }
}

const dateOrNull = (v: unknown): Date | null => (v == null ? null : new Date(v as string | Date))

/** The newest sample of every account still being sampled. */
export async function loadReadings(sql: SQL, now: number): Promise<Reading[]> {
  const since = new Date(now - ACTIVE_WITHIN_MS).toISOString()
  const rows = await sql`
    SELECT DISTINCT ON (account) account, sampled_at, five_hour_pct, seven_day_pct, five_hour_resets_at,
           seven_day_resets_at
    FROM usage.quota_samples
    WHERE sampled_at >= ${since}::timestamptz
    ORDER BY account, sampled_at DESC`
  return rows.map((r: Record<string, unknown>) => ({
    account: String(r.account),
    sampledAt: new Date(r.sampled_at as string | Date),
    fiveHourPct: (r.five_hour_pct as number | null) ?? null,
    sevenDayPct: (r.seven_day_pct as number | null) ?? null,
    fiveHourResetsAt: dateOrNull(r.five_hour_resets_at),
    sevenDayResetsAt: dateOrNull(r.seven_day_resets_at),
  }))
}

const pad = (n: number) => String(n).padStart(2, '0')

/** The last weekly percent of each 6-hour bucket of the last 7 days, per account in `accounts`. */
export async function loadWeeklySeries(
  sql: SQL,
  accounts: string[],
  now: number,
): Promise<WeeklySeries> {
  const last = Math.floor(now / BUCKET_MS) * BUCKET_MS
  const starts = Array.from({ length: BUCKETS }, (_, i) => last - (BUCKETS - 1 - i) * BUCKET_MS)
  const rows = await sql`
    SELECT account, date_bin('6 hours', sampled_at, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS bucket,
           (array_agg(seven_day_pct ORDER BY sampled_at DESC))[1] AS pct
    FROM usage.quota_samples
    WHERE sampled_at >= ${new Date(starts[0]!).toISOString()}::timestamptz
      AND sampled_at <= ${new Date(now).toISOString()}::timestamptz AND seven_day_pct IS NOT NULL
    GROUP BY account, bucket`
  const byAccount = new Map<string, Map<number, number>>()
  for (const r of rows as Array<Record<string, unknown>>) {
    const name = String(r.account)
    const buckets = byAccount.get(name) ?? new Map<number, number>()
    buckets.set(new Date(r.bucket as string | Date).getTime(), r.pct as number)
    byAccount.set(name, buckets)
  }
  return {
    x: starts.map((t) => {
      const d = new Date(t)
      return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}h`
    }),
    series: accounts.toSorted().map((name) => ({
      name,
      values: starts.map((t) => byAccount.get(name)?.get(t) ?? null),
    })),
  }
}

/** The pin as it would be PUT now, or null when no account has a reading. */
export async function buildPin(sql: SQL, now = Date.now()): Promise<PinBody | null> {
  const readings = await loadReadings(sql, now)
  if (readings.length === 0) return null
  const weekly = await loadWeeklySeries(
    sql,
    readings.map((r) => r.account),
    now,
  )
  return buildPinBody({ readings, weekly, now })
}

export interface PinOptions {
  /** Replace the HTTP client (tests). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** Replace `secrets-run read` (tests). */
  secret?: (ref: string) => Promise<string>
  now?: () => number
}

/** `secrets-run read <ref>` (never `op`: it hangs on a headless Mac); throws when it does not resolve. */
async function readSecret(ref: string): Promise<string> {
  const proc = Bun.spawn(['secrets-run', 'read', ref], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: SECRET_TIMEOUT_MS,
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0 || !out.trim())
    throw new Error(`secrets-run read ${ref} exited ${code}: ${err.trim().slice(0, 200)}`)
  return out.trim()
}

export type PinOutcome = 'put' | 'skipped'

/**
 * PUT the pin. `skipped` when no account has a reading (nothing is read from secrets-run or sent: the card then
 * goes stale on its own, which is the truth). Throws when Iris or a secret cannot be reached or Iris refuses the pin;
 * the caller decides whether that is fatal (`ingest` logs it, the `pin` command exits 1).
 */
export async function putPin(sql: SQL, opts: PinOptions = {}): Promise<PinOutcome> {
  const body = await buildPin(sql, (opts.now ?? Date.now)())
  if (!body) {
    log.info('pin: no quota reading, nothing to put')
    return 'skipped'
  }
  const read = opts.secret ?? readSecret
  const [base, token] = await Promise.all([read(IRIS_URL_REF), read(IRIS_TOKEN_REF)])
  const send = opts.fetch ?? ((url, init) => fetch(url, init))
  const res = await send(`${base.replace(/\/+$/, '')}/v1/pins/${PIN_KEY}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200)
    throw new Error(`iris answered ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  log.info(`pin: ${PIN_KEY} put (${res.status})`)
  return 'put'
}
