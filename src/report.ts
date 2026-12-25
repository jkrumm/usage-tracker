import type { SQL } from 'bun'
import { getSessionBaseUrl } from './models.ts'

// Read-side queries for the CLI, over the Postgres usage schema. All output is plain aligned text (stdout) so it
// pipes cleanly; no box-drawing.

export type GroupBy =
  | 'source'
  | 'model'
  | 'model_class'
  | 'billing'
  | 'day'
  | 'machine'
  | 'lane'
  | 'account'
  | 'iu_key'
  | 'repo'
  | 'role'
  | 'subagent_type'
  | 'effort'
  | 'tool'

interface StatRow {
  key: string
  records: number
  input: number
  output: number
  cacheWrite: number
  reasoning: number
  costUsd: number | null
}

/** Whitelisted: the only strings ever spliced into the query. `iu_key` is the IU key id, stored in `api_key`. */
const GROUP_EXPR: Record<GroupBy, string> = {
  source: 'source',
  model: "coalesce(model, '(unknown)')",
  model_class: "coalesce(usage.model_class(model), '(unknown)')",
  billing: 'billing',
  day: "to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD')",
  machine: "coalesce(machine, '(unknown)')",
  lane: "coalesce(lane, '(none)')",
  // An account has separate spends that must not merge: its Max window and its API credit.
  account: `CASE WHEN account IS NULL THEN '(n/a)'
    WHEN billing = 'max' THEN account || ' (max)'
    WHEN billing = 'api_credit' THEN account || ' (api_credit)'
    ELSE account || ' (' || billing || ')' END`,
  iu_key: "coalesce(api_key, '(n/a)')",
  repo: "coalesce(repo, '(none)')",
  // lane_detail.role is the factory role of the session (or of the tree a subagent belongs to), lane_detail.subagent_type
  // the agent type of a subagent record; effort is the request's reasoning effort.
  role: "coalesce(lane_detail->>'role', '(none)')",
  subagent_type: "coalesce(lane_detail->>'subagent_type', '(none)')",
  effort: "coalesce(effort, '(none)')",
  // The canonical tool vocabulary (usage.tool_of, migration 0021), a column of usage.records_unique.
  tool: 'tool',
}

export const GROUP_BY_DIMS = Object.keys(GROUP_EXPR) as GroupBy[]

// Reads usage.records_unique: the gateway mirror copies (docs/usage-schema.md, Duplicates) are not counted twice.
export async function stats(
  sql: SQL,
  opts: { by: GroupBy; sinceDays?: number },
): Promise<StatRow[]> {
  const expr = GROUP_EXPR[opts.by]
  if (!expr) throw new Error(`--by must be one of: ${GROUP_BY_DIMS.join(', ')}`)
  // Error rows carry no tokens and would only dilute counts — keep token/cost
  // aggregates to successful requests; the error rate lives in `sources`.
  //
  // cache_read_tokens is deliberately NOT summed here: Anthropic reports it as
  // the full accumulated prior context re-read from cache on *every* turn, not
  // a delta, so summing it across many rows re-counts the same underlying
  // tokens repeatedly and inflates the total. Cache writes (cache creation) are
  // genuinely incremental per turn, so they are safe to sum. cost_usd is
  // unaffected — it's computed per-row with cache_read's own cheap rate
  // before being summed, so dollar totals stay correct.
  const since = opts.sinceDays ? Math.floor(opts.sinceDays) : null
  const rows = await sql.unsafe(
    `SELECT ${expr} AS key,
            count(*)::int                                        AS records,
            coalesce(sum(input_tokens), 0)::float8               AS input,
            coalesce(sum(output_tokens), 0)::float8              AS output,
            coalesce(sum(cache_write_5m_tokens + cache_write_1h_tokens), 0)::float8 AS "cacheWrite",
            coalesce(sum(reasoning_tokens), 0)::float8           AS reasoning,
            sum(cost_usd)::float8                                AS "costUsd"
     FROM usage.records_unique
     WHERE outcome = 'ok' AND ($1::int IS NULL OR ts >= now() - make_interval(days => $1::int))
     GROUP BY 1
     ORDER BY "costUsd" DESC NULLS LAST, records DESC`,
    [since],
  )
  return rows as StatRow[]
}

export interface UnpricedModel {
  model: string
  rows: number
}

/**
 * Rows no price covers (cost_source = 'none') — a new/unrecognized model id
 * is NULL-cost otherwise, which looks identical to a genuinely free local
 * model. Grouped by model so the ingest summary can name the culprit instead
 * of just a count. `recent` (the ingest's line) keeps the last 7 days, without
 * failed calls and without the placeholder that is no model; a call with 0
 * tokens stays, speech calls have none. Without it: all time (`sources`).
 */
export async function unpricedByModel(
  sql: SQL,
  opts: { recent?: boolean; now?: Date } = {},
): Promise<UnpricedModel[]> {
  const since = new Date((opts.now ?? new Date()).getTime() - UNPRICED_DAYS * 86_400_000)
  const recent = opts.recent
    ? sql`AND ts >= ${since.toISOString()} AND outcome IS DISTINCT FROM 'error' AND model IS DISTINCT FROM ${NOT_A_MODEL}`
    : sql``
  const rows = await sql`
    SELECT coalesce(model, '(unknown)') AS model, count(*)::int AS rows
    FROM usage.records
    WHERE cost_source = 'none' ${recent}
    GROUP BY 1
    ORDER BY 2 DESC`
  return rows.map((r: Record<string, unknown>) => ({
    model: String(r.model),
    rows: Number(r.rows),
  }))
}

/** A model with this many unpriced Max records in the window fails `health`. */
const UNPRICED_MAX_LIMIT = 100
const UNPRICED_DAYS = 7
/** Not a model: the placeholder Claude Code writes for a locally generated message; deliberately without a price. */
const NOT_A_MODEL = '<synthetic>'

export interface UnpricedMaxModel {
  model: string
  rows: number
  tokens: number
}

/**
 * Models with more than `limit` Max records of the last 7 days that no price covers. Max records carry the window share
 * (cost-weighted), so an unpriced model silently gets none: a new model id needs its alias in `src/prices/aliases.ts` before
 * its first day of use, and this names it when that was missed.
 */
export async function unpricedMaxModels(
  sql: SQL,
  opts: { limit?: number; now?: Date } = {},
): Promise<UnpricedMaxModel[]> {
  const since = new Date((opts.now ?? new Date()).getTime() - UNPRICED_DAYS * 86_400_000)
  const rows = await sql`
    SELECT coalesce(model, '(unknown)') AS model, count(*)::int AS rows,
           sum(input_tokens + output_tokens + reasoning_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens)::float8 AS tokens
    FROM usage.records
    WHERE billing = 'max' AND cost_usd IS NULL AND ts >= ${since.toISOString()}::timestamptz
      AND coalesce(model, '') <> ${NOT_A_MODEL}
    GROUP BY 1
    HAVING count(*) > ${opts.limit ?? UNPRICED_MAX_LIMIT}::int
    ORDER BY 2 DESC`
  return rows.map((r: Record<string, unknown>) => ({
    model: String(r.model),
    rows: Number(r.rows),
    tokens: Number(r.tokens),
  }))
}

export function formatUnpricedMax(models: UnpricedMaxModel[]): string {
  return models
    .map(
      (m) =>
        `prices: ${m.model} has ${m.rows} Max records without a price in the last ${UNPRICED_DAYS} days (${(m.tokens / 1e6).toFixed(1)}M tokens, no window share): add its alias to src/prices/aliases.ts, then \`make prices-sync\` and \`make reprice\``,
    )
    .join('\n')
}

export interface SourceStatus {
  source: string
  records: number
  lastRunAt: string | null
  lastStatus: string | null
  lastNote: string | null
  errors: number
  total: number
}

export async function sourceStatus(sql: SQL): Promise<SourceStatus[]> {
  // errors/total come from the rows themselves (LEFT JOIN), so sources that
  // never log failures simply show 0 — only the bridge surfaces a real rate.
  const rows = await sql`
    SELECT cs.source                               AS source,
           coalesce(oc.total, 0)::float8           AS records,
           to_char(cs.last_run_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS "lastRunAt",
           cs.last_status                          AS "lastStatus",
           cs.last_note                            AS "lastNote",
           coalesce(oc.errors, 0)::int             AS errors,
           coalesce(oc.total, 0)::int              AS total
    FROM usage.collector_state cs
    LEFT JOIN (
      SELECT source,
             count(*) FILTER (WHERE outcome = 'error') AS errors,
             count(*)                                  AS total
      FROM usage.records
      GROUP BY source
    ) oc ON oc.source = cs.source
    ORDER BY cs.source`
  return rows as unknown as SourceStatus[]
}

export interface BillingAuditRow {
  sessionId: string
  records: number
  models: string
  billings: string
  /** Distinct accounts on the session's Max rows ("" when none, e.g. an IU session). */
  accounts: string
  costUsd: number | null
  firstTs: string
  lastTs: string
  liveLabel: 'expired/missing' | 'max (c)' | 'iu (ca)'
  multiBilling: boolean
  mismatch: boolean
}

/**
 * Per-session view over claude-code rows, cross-referenced against the live
 * hook log (`getSessionBaseUrl`) rather than trusting the stored `billing`
 * column alone — that's the whole point of the audit. A session showing more
 * than one distinct `billing` value is a bug post-fix (every row in a session,
 * subagents included, must bill the same way); `mismatch` is only set when the
 * live log can still answer (inside its 3-day retention). A non-empty live
 * base_url means `api_key` billing, an empty one `max`.
 */
export async function sessionBillingAudit(
  sql: SQL,
  opts: { sinceDays?: number; sessionId?: string } = {},
): Promise<BillingAuditRow[]> {
  const since = opts.sinceDays ? Math.floor(opts.sinceDays) : null
  const rows = await sql`
    SELECT s.source_session_id                                   AS "sessionId",
           count(*)::int                                         AS records,
           coalesce(string_agg(DISTINCT r.model, ','), '')       AS models,
           coalesce(string_agg(DISTINCT r.billing, ','), '')     AS billings,
           coalesce(string_agg(DISTINCT r.account, ','), '')     AS accounts,
           sum(r.cost_usd)::float8                               AS "costUsd",
           to_char(min(r.ts) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "firstTs",
           to_char(max(r.ts) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "lastTs"
    FROM usage.records r
    JOIN usage.sessions s ON s.id = r.session_id
    WHERE r.source = 'claude-code'
      AND (${since}::int IS NULL OR r.ts >= now() - make_interval(days => ${since}::int))
      AND (${opts.sessionId ?? null}::text IS NULL OR s.source_session_id = ${opts.sessionId ?? null}::text)
    GROUP BY 1
    ORDER BY max(r.ts) DESC`

  return rows.map((row: Record<string, unknown>) => {
    const sessionId = String(row.sessionId)
    const liveBaseUrl = getSessionBaseUrl(sessionId)
    const liveLabel: BillingAuditRow['liveLabel'] =
      liveBaseUrl === undefined ? 'expired/missing' : liveBaseUrl ? 'iu (ca)' : 'max (c)'
    const billingValues = String(row.billings).split(',').filter(Boolean)
    const expected = liveBaseUrl === undefined ? null : liveBaseUrl ? 'api_key' : 'max'
    return {
      sessionId,
      records: Number(row.records),
      models: String(row.models),
      billings: String(row.billings),
      accounts: String(row.accounts),
      costUsd: row.costUsd == null ? null : Number(row.costUsd),
      firstTs: String(row.firstTs),
      lastTs: String(row.lastTs),
      liveLabel,
      multiBilling: billingValues.length > 1,
      mismatch: expected != null && !(billingValues.length === 1 && billingValues[0] === expected),
    }
  })
}

// ── formatting ──────────────────────────────────────────────────────────────

export function formatStats(rows: StatRow[], by: GroupBy): string {
  if (rows.length === 0) return '(no data — run `ingest` first)'

  const header = [
    pad(by, 22),
    r('records', 9),
    r('input', 13),
    r('output', 12),
    r('cacheW', 12),
    r('cost $', 11),
  ]
  const lines = [header.join('  ')]
  lines.push('-'.repeat(header.join('  ').length))

  let tCost = 0
  for (const row of rows) {
    tCost += row.costUsd ?? 0
    lines.push(
      [
        pad(row.key, 22),
        r(num(row.records), 9),
        r(num(row.input), 13),
        r(num(row.output), 12),
        r(num(row.cacheWrite), 12),
        r(row.costUsd == null ? 'n/a' : usd(row.costUsd), 11),
      ].join('  '),
    )
  }
  lines.push('-'.repeat(header.join('  ').length))
  lines.push(
    [pad('TOTAL', 22), r('', 9), r('', 13), r('', 12), r('', 12), r(usd(tCost), 11)].join('  '),
  )
  return lines.join('\n')
}

export function formatSources(rows: SourceStatus[]): string {
  if (rows.length === 0) return '(no collector state yet — run `ingest`)'
  const lines = [
    [
      pad('source', 14),
      r('records', 9),
      pad('status', 9),
      r('err%', 7),
      pad('last run (UTC)', 22),
      'note',
    ].join('  '),
  ]
  for (const s of rows) {
    lines.push(
      [
        pad(s.source, 14),
        r(num(s.records), 9),
        pad(s.lastStatus ?? '-', 9),
        r(errPct(s), 7),
        pad(s.lastRunAt ?? '-', 22),
        s.lastNote ?? '',
      ].join('  '),
    )
  }
  return lines.join('\n')
}

export function formatBillingAudit(rows: BillingAuditRow[]): string {
  if (rows.length === 0) return '(no claude-code sessions in range)'

  const header = [
    pad('session', 36),
    r('rows', 5),
    pad('models', 24),
    pad('billing', 14),
    pad('live', 15),
    pad('last (UTC)', 20),
    pad('acct', 8),
    'flags',
  ]
  const lines = [header.join('  ')]
  lines.push('-'.repeat(header.join('  ').length))

  let flagged = 0
  for (const row of rows) {
    const flags = [row.multiBilling && 'MULTI-BILLING', row.mismatch && 'MISMATCH']
      .filter(Boolean)
      .join(' ')
    if (flags) flagged++
    lines.push(
      [
        pad(row.sessionId, 36),
        r(num(row.records), 5),
        pad(row.models, 24),
        pad(row.billings, 14),
        pad(row.liveLabel, 15),
        pad(row.lastTs, 20),
        pad(row.accounts || '-', 8),
        flags,
      ].join('  '),
    )
  }
  lines.push('-'.repeat(header.join('  ').length))
  lines.push(`${rows.length} session${rows.length === 1 ? '' : 's'}, ${flagged} flagged`)
  return lines.join('\n')
}

// "-" when nothing seen yet, "0%" when clean, else one decimal (e.g. "4.2%").
const errPct = (s: SourceStatus): string => {
  if (s.total === 0) return '-'
  if (s.errors === 0) return '0%'
  return `${((s.errors / s.total) * 100).toFixed(1)}%`
}

const num = (n: number | null) => (n ?? 0).toLocaleString('en-US')
const usd = (n: number) => `$${n.toFixed(n < 10 ? 4 : 2)}`
const pad = (s: string, w: number) => s.padEnd(w).slice(0, Math.max(w, s.length))
const r = (s: string, w: number) => s.padStart(w)

export interface StaleSource {
  source: string
  /** Newest row's `ts`, or null when the source has never produced a row. */
  newestTs: string | null
  ageHours: number | null
  limitHours: number
}

/**
 * Sources whose newest row is older than their declared cadence. Judged on the
 * rows themselves (`max(ts)` in usage.records), not on collector_state: a
 * collector pointed at a moved store still reports `ok` with zero records,
 * which is exactly how the agent-gateway OpenCode spend went missing. Only
 * collectors present on this machine count.
 */
export async function staleSources(
  sql: SQL,
  collectors: ReadonlyArray<{
    source: string
    staleAfterHours?: number | null
    available(sql?: SQL): boolean | Promise<boolean>
    /** Freshness for sources that keep no records rows (default: newest usage.records.ts). */
    newest?(sql: SQL): Promise<string | null>
  }>,
  now = new Date(),
): Promise<StaleSource[]> {
  const watched = collectors.filter((c) => c.staleAfterHours != null)
  if (watched.length === 0) return []
  // One grouped read for every source instead of a max(ts) scan per source.
  const rows = await sql`SELECT source, max(ts) AS ts FROM usage.records GROUP BY source`
  const newestBySource = new Map<string, string>(
    rows.map((r: Record<string, unknown>) => [
      String(r.source),
      new Date(r.ts as string | Date).toISOString(),
    ]),
  )

  const stale: StaleSource[] = []
  for (const c of watched) {
    const limit = c.staleAfterHours as number
    const newestTs = (c.newest ? await c.newest(sql) : null) ?? newestBySource.get(c.source) ?? null
    // A source that has produced rows but whose store vanished is the moved-store
    // failure itself; only a source never seen on this machine is exempt.
    if (!(await c.available(sql)) && newestTs === null) continue
    const ageHours = newestTs ? (now.getTime() - Date.parse(newestTs)) / 3_600_000 : null
    // A non-finite or future-dated newest row (beyond clock skew) can't prove
    // freshness, so it counts as stale rather than passing every comparison.
    const fresh = ageHours !== null && ageHours >= -FUTURE_SKEW_HOURS && ageHours <= limit
    if (!fresh) stale.push({ source: c.source, newestTs, ageHours, limitHours: limit })
  }
  return stale
}

const FUTURE_SKEW_HOURS = 1

export function formatStale(stale: StaleSource[]): string {
  return stale
    .map((s) =>
      s.ageHours === null || !Number.isFinite(s.ageHours)
        ? `stale: ${s.source} has no rows (limit ${s.limitHours}h)`
        : `stale: ${s.source} newest row ${s.newestTs} is ${s.ageHours.toFixed(1)}h old (limit ${s.limitHours}h)`,
    )
    .join('\n')
}

/** Passes of `ingest` that keep no records rows: their only trace is a usage.collector_state row. */
const PASS_KEYS = [
  'credit',
  'repair',
  'window-share',
  'cube',
  'account-picks',
  'week-weights',
] as const
/** The same bound as Argo's usage-collectors source, so the two never disagree. */
const PASS_STALE_HOURS = 3
/** Passes that run on every tick or hourly; `account-picks` writes nothing when the picks file is absent and `week-weights`
 * runs weekly, so neither has an age bound. */
const PASS_AGE_CHECKED = new Set<string>(['credit', 'repair', 'window-share', 'cube'])

export interface PassProblem {
  source: string
  kind: 'error' | 'stopped'
  lastRunAt: string
  note: string | null
}

/**
 * A pass of `ingest` (credit, repair, window-share, cube, account-picks, week-weights) whose last outcome is `error`, or, for the first
 * four, whose last run is over 3 h old (`PASS_STALE_HOURS`). A missing row is no problem (a new host). `ingest` exits 0 when a
 * pass fails, so this is the only place a failed pass shows outside the log.
 */
export async function passHealth(sql: SQL, now = new Date()): Promise<PassProblem[]> {
  const rows = await sql`
    SELECT source, last_status, last_note, last_run_at
    FROM usage.collector_state
    WHERE source = ANY(${PASS_KEYS as unknown as string[]})`
  const problems: PassProblem[] = []
  for (const key of PASS_KEYS) {
    const row = rows.find((r: Record<string, unknown>) => r.source === key)
    if (!row) continue
    const lastRunAt = new Date(row.last_run_at as string | Date)
    const note = (row.last_note as string | null) ?? null
    if (row.last_status === 'error') {
      problems.push({ source: key, kind: 'error', lastRunAt: lastRunAt.toISOString(), note })
      continue
    }
    const ageHours = (now.getTime() - lastRunAt.getTime()) / 3_600_000
    if (PASS_AGE_CHECKED.has(key) && !(ageHours <= PASS_STALE_HOURS))
      problems.push({ source: key, kind: 'stopped', lastRunAt: lastRunAt.toISOString(), note })
  }
  return problems
}

export function formatPassHealth(problems: PassProblem[]): string {
  return problems
    .map((p) =>
      p.kind === 'error'
        ? `pass: ${p.source} is in status error since ${p.lastRunAt}${p.note ? `: ${p.note}` : ''}`
        : `pass: ${p.source} has not run since ${p.lastRunAt} (limit ${PASS_STALE_HOURS}h)`,
    )
    .join('\n')
}

/** Groups whose prompts are unique per call, so no cache can help them; each entry names why. Empty until a group needs one. */
export const ZERO_CACHE_ALLOW: Array<{ workflow: string; model: string; reason: string }> = []

export interface ZeroCacheGroup {
  workflow: string
  model: string
  calls: number
  medianPrompt: number
  /** The prompt size below which the model's cache never engages (512 Claude, 1024 OpenAI). */
  minPrompt: number
  /** The group's prompts at list price as uncached input (no cache read in the group, so every prompt token is input); null when the model has no price on record. */
  uncachedUsd: number | null
}

export interface ZeroCacheOptions {
  /** The window `[from, to)`: the weekly report passes its ISO week. */
  from: Date
  to: Date
  /** Calls a group needs to be returned. */
  minCalls: number
}

/** The prompt size below which a model's cache never engages; null for a family the rule does not judge. */
function cacheMinimum(model: string): number | null {
  if (model.startsWith('claude')) return 512
  if (model.startsWith('gpt')) return 1024
  return null
}

/**
 * A gateway workflow and model group that sends prompts long enough to cache and reads none: a route that quietly stopped
 * caching. Reads usage.records_unique, gateway rows only, with the cache fields the gateway reports for each call.
 */
export async function zeroCacheGroups(
  sql: SQL,
  { from, to, minCalls }: ZeroCacheOptions,
): Promise<ZeroCacheGroup[]> {
  const rows = (await sql`
    WITH calls AS (
      SELECT coalesce(lane_detail->>'workflow', lane_detail->>'caller', '(none)') AS workflow, model, ts, grain,
             input_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens AS prompt,
             cache_read_tokens AS cache_read
      FROM usage.records_unique
      WHERE source = 'gateway' AND outcome = 'ok' AND model IS NOT NULL
        AND ts >= ${from.toISOString()}::timestamptz AND ts < ${to.toISOString()}::timestamptz)
    SELECT c.workflow, c.model, count(*)::int AS calls,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY c.prompt::float8) AS median_prompt,
           sum(c.cache_read)::float8 AS cache_read,
           sum(p.cost_usd)::float8 AS uncached_usd
    FROM calls c
    CROSS JOIN LATERAL usage.compute_cost(c.model, c.ts, c.prompt, 0, 0, 0, 0, 0, c.grain, NULL) p
    GROUP BY c.workflow, c.model`) as Array<{
    workflow: string
    model: string
    calls: number
    median_prompt: number
    cache_read: number
    uncached_usd: number | null
  }>
  const groups: ZeroCacheGroup[] = []
  for (const row of rows) {
    const minimum = cacheMinimum(row.model)
    if (minimum === null || Number(row.calls) < minCalls) continue
    if (Number(row.cache_read) > 0 || Number(row.median_prompt) <= minimum) continue
    if (ZERO_CACHE_ALLOW.some((a) => a.workflow === row.workflow && a.model === row.model)) continue
    groups.push({
      workflow: row.workflow,
      model: row.model,
      calls: Number(row.calls),
      medianPrompt: Number(row.median_prompt),
      minPrompt: minimum,
      uncachedUsd: row.uncached_usd === null ? null : Number(row.uncached_usd),
    })
  }
  return groups.sort((a, b) => b.calls - a.calls || a.workflow.localeCompare(b.workflow))
}

/** Share of the last 7 days' tokens with no repo above which `health` fails (docs/usage-schema.md §Attribution health). */
export const REPO_NULL_SHARE_LIMIT = 0.1
const ATTRIBUTION_DAYS = 7

export interface AttributionHealth {
  /** Repo values of the last 7 days that are not a known repo (a directory, an `iu/` directory or a retired one). */
  unknownRepos: Array<{ repo: string; rows: number }>
  /** Share of the last 7 days' tokens (records_unique) with a NULL repo; null when there are no tokens. */
  nullShare: number | null
  limit: number
  /** The heaviest source / project_raw shapes among the NULL-repo rows (uuid worktree names folded). */
  shapes: Array<{ shape: string; tokens: number }>
  ok: boolean
}

/**
 * The attribution guard of `health`: a repo value nobody knows (a typo, a renamed repo the rules do not map) and too
 * many tokens without a repo both fail it, so a new source or a new directory cannot silently fall out of Argo's project
 * dimension. Reads usage.records_unique, the rows Argo reads.
 */
export async function attributionHealth(
  sql: SQL,
  opts: { known: { has(repo: string): boolean }; limit?: number; now?: Date },
): Promise<AttributionHealth> {
  const limit = opts.limit ?? REPO_NULL_SHARE_LIMIT
  const since = new Date((opts.now ?? new Date()).getTime() - ATTRIBUTION_DAYS * 86_400_000)
  const byRepo = await sql`
    SELECT repo, count(*)::int AS rows,
           sum(input_tokens + output_tokens + reasoning_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens)::float8 AS tokens
    FROM usage.records_unique WHERE ts >= ${since.toISOString()}::timestamptz GROUP BY repo`
  let total = 0
  let nullTokens = 0
  const unknownRepos: AttributionHealth['unknownRepos'] = []
  for (const row of byRepo as Array<{ repo: string | null; rows: number; tokens: number }>) {
    total += Number(row.tokens)
    if (row.repo === null) nullTokens += Number(row.tokens)
    else if (!opts.known.has(row.repo))
      unknownRepos.push({ repo: row.repo, rows: Number(row.rows) })
  }
  const nullShare = total > 0 ? nullTokens / total : null
  const over = nullShare !== null && nullShare > limit
  const shapes = over
    ? (
        (await sql`
        SELECT source || ' | ' || coalesce(regexp_replace(project_raw, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<uuid>', 'g'), '(null)') AS shape,
               sum(input_tokens + output_tokens + reasoning_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens)::float8 AS tokens
        FROM usage.records_unique WHERE repo IS NULL AND ts >= ${since.toISOString()}::timestamptz
        GROUP BY 1 ORDER BY 2 DESC LIMIT 8`) as Array<{ shape: string; tokens: number }>
      ).map((s) => ({
        shape: s.shape,
        tokens: Number(s.tokens),
      }))
    : []
  return {
    unknownRepos: unknownRepos.sort((a, b) => b.rows - a.rows),
    nullShare,
    limit,
    shapes,
    ok: unknownRepos.length === 0 && !over,
  }
}

export function formatAttributionHealth(h: AttributionHealth): string {
  const lines: string[] = []
  if (h.unknownRepos.length > 0)
    lines.push(
      `attribution: unknown repo in the last ${ATTRIBUTION_DAYS} days: ${h.unknownRepos.map((u) => `${u.repo} (${u.rows} rows)`).join(', ')}`,
    )
  if (h.nullShare !== null && h.nullShare > h.limit) {
    lines.push(
      `attribution: ${(h.nullShare * 100).toFixed(1)}% of the last ${ATTRIBUTION_DAYS} days' tokens have no repo (limit ${(h.limit * 100).toFixed(0)}%), top project_raw shapes:`,
    )
    for (const s of h.shapes) lines.push(`  ${(s.tokens / 1e6).toFixed(1)}M  ${s.shape}`)
  }
  return lines.join('\n')
}

/** Every text call since this instant carries an effort: the gateway reads it from the request body from here on. */
const EFFORT_SINCE = '2026-12-22T12:00:00Z'
/** Share of the last day's text calls without an effort above which `health` fails. */
const EFFORT_NULL_LIMIT = 0.02
const CAPTURE_HOURS = 24

export interface CaptureHealth {
  /** Text calls of the last day (Claude Code, and the gateway's three text paths), and those without an effort. */
  textCalls: number
  noEffort: number
  /** The callers with the most calls without an effort. */
  callers: string[]
  /** Calls of the last 7 days in the records and in the hourly cube: they must be equal. */
  recordCalls: number
  cubeCalls: number
  ok: boolean
}

/**
 * What Argo's Explore page rests on: a call whose effort nobody recorded cannot be split by effort, and a cube that
 * disagrees with the records shows wrong sums. Both would otherwise only be noticed on the page.
 */
export async function captureHealth(
  sql: SQL,
  opts: { now?: Date; effortSince?: string } = {},
): Promise<CaptureHealth> {
  const now = opts.now ?? new Date()
  const day = new Date(now.getTime() - CAPTURE_HOURS * 3_600_000).toISOString()
  const floor = new Date(opts.effortSince ?? EFFORT_SINCE).toISOString()
  const since = day > floor ? day : floor
  const callers = (await sql`
    SELECT CASE WHEN source = 'gateway' THEN coalesce(lane_detail->>'caller', 'gateway') ELSE source END AS caller,
           count(*)::int AS calls, count(*) FILTER (WHERE effort IS NULL)::int AS missing
    FROM usage.records_unique
    WHERE ts >= ${since}::timestamptz AND outcome = 'ok' AND coalesce(model, '') <> ${NOT_A_MODEL}
      AND (source = 'claude-code' OR (source = 'gateway' AND raw->>'path' IN
        ('/anthropic/v1/messages', '/openai/v1/chat/completions', '/openai/v1/responses')))
    GROUP BY 1`) as Array<{ caller: string; calls: number; missing: number }>
  const week = new Date(Math.floor(now.getTime() / 3_600_000 - 168) * 3_600_000).toISOString()
  // One statement, one snapshot: a write between two reads would look like a difference.
  const [parity] = await sql`
    SELECT (SELECT count(*) FROM usage.records_unique WHERE ts >= ${week}::timestamptz)::float8 AS records,
           (SELECT coalesce(sum(calls), 0) FROM usage.records_cube WHERE hour >= ${week}::timestamptz)::float8 AS cube`
  const textCalls = callers.reduce((sum, c) => sum + Number(c.calls), 0)
  const noEffort = callers.reduce((sum, c) => sum + Number(c.missing), 0)
  const recordCalls = Number(parity.records)
  const cubeCalls = Number(parity.cube)
  return {
    textCalls,
    noEffort,
    callers: callers
      .filter((c) => c.missing > 0)
      .sort((a, b) => b.missing - a.missing)
      .slice(0, 5)
      .map((c) => `${c.caller} (${c.missing} of ${c.calls})`),
    recordCalls,
    cubeCalls,
    ok: noEffort <= textCalls * EFFORT_NULL_LIMIT && recordCalls === cubeCalls,
  }
}

export function formatCaptureHealth(h: CaptureHealth): string {
  const lines: string[] = []
  if (h.noEffort > h.textCalls * EFFORT_NULL_LIMIT)
    lines.push(
      `capture: ${h.noEffort} of ${h.textCalls} text calls of the last ${CAPTURE_HOURS} h have no effort: ${h.callers.join(', ')}`,
    )
  if (h.recordCalls !== h.cubeCalls)
    lines.push(
      `capture: the hourly cube holds ${h.cubeCalls} calls of the last 7 days, the records ${h.recordCalls}: mark every hour dirty and refresh (docs/usage-schema.md §Hourly cube)`,
    )
  return lines.join('\n')
}
