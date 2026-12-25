import type { SQL } from 'bun'
import { collectPicks } from './collectors/account-picks.ts'
import { collectQuota } from './collectors/claude-quota.ts'
import { runCreditPass, type CreditPassOptions, type CreditPassResult } from './credit/index.ts'
import { collectPortal, type PortalFetcher } from './collectors/iu-portal.ts'
import { collectors as allCollectors } from './collectors/index.ts'
import { withSpan, type Span } from 'basalt-server/telemetry'
import { log } from './log.ts'
import { putPin, type PinOptions, type PinOutcome } from './pin.ts'
import { markSessionEnvsPersisted, pendingSessionEnvs, useStoredSessionEnvs } from './models.ts'
import { upsertSessionEvents } from './pg/events.ts'
import { repairAttribution, type RepairOptions, type RepairResult } from './pg/repair.ts'
import { upsertSessionEnv } from './pg/session-env.ts'
import { loadCursor, loadSessionEnvTable, loadState, saveCursor, saveState } from './pg/state.ts'
import { refreshWindowShare } from './pg/window-share.ts'
import { refreshCube } from './pg/cube.ts'
import { storeWeekWeights } from './week-weights.ts'
import { upsertRecords } from './pg/writer.ts'
import { unpricedByModel, type UnpricedModel } from './report.ts'
import { syncIumac } from './remote.ts'
import type { SyncResult } from './remote.ts'
import type { CollectBatch, Collector, SessionEvent } from './types.ts'

/** State-only key in usage.collector_state: the credit pass's last attempt (cursor) and outcome. */
const CREDIT_SOURCE = 'credit'
const CREDIT_EVERY_MS = 3_600_000
/** State-only key in usage.collector_state: the attribution repair pass's last attempt (cursor) and outcome. */
const REPAIR_SOURCE = 'repair'
const REPAIR_EVERY_MS = 3_600_000
/** State-only key in usage.collector_state: the last good refresh of the stored window share (cursor) and the last outcome. */
const WINDOW_SHARE_SOURCE = 'window-share'
const WINDOW_SHARE_EVERY_MS = 3_600_000
/** State-only key in usage.collector_state: the last weekly fit of the stored weights (cursor) and its outcome. */
const WEEK_WEIGHTS_SOURCE = 'week-weights'
const WEEK_WEIGHTS_EVERY_MS = 7 * 86_400_000
/** State-only key: the last refresh of the hourly cube (src/pg/cube.ts). */
const CUBE_SOURCE = 'cube'
/** State-only key in usage.collector_state: the account-picks byte offset (cursor) and the last outcome of that pass. */
const ACCOUNT_PICKS_SOURCE = 'account-picks'

const PASS_ERROR_NOTE_MAX = 500

/**
 * A throwing pass is logged and stored as `error` in usage.collector_state, so `health` can fail on it. No cursor is
 * passed: the stored one (and with it the hourly throttle) stays as it was. Never throws: Postgres may be the failure.
 */
async function recordPassError(sql: SQL, source: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err)
  log.error(`${source}: ${message}`)
  await saveState(sql, source, {
    status: 'error',
    note: message.slice(0, PASS_ERROR_NOTE_MAX),
  }).catch((saveErr) =>
    log.error(
      `${source}: could not record the error: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`,
    ),
  )
}

export interface SourceResult {
  source: string
  status: 'ok' | 'skipped' | 'error'
  processed: number
  newRows: number
  note?: string
}

export interface IngestSummary {
  results: SourceResult[]
  /** Rows priced at nothing (cost_source = 'none'), by model — an unknown
   * model id is otherwise indistinguishable from a genuinely free one. */
  unpriced: UnpricedModel[]
  /** New quota_samples / account_picks rows this run. */
  quota: number
  picks: number
  /** IU portal cost cells written this run (0 when throttled, unreachable or failed). */
  portal: number
  /** The credit pass: its counts, `'throttled'` (ran within the hour) or null (not asked for, or Postgres failed). */
  credit: CreditPassResult | 'throttled' | null
  /** The attribution repair pass: its counts, `'throttled'` (ran within the hour) or null (not asked for, or it failed). */
  repair: RepairResult | 'throttled' | null
  /** The Iris pin: what the PUT did, or null (not asked for, or it failed; a failure is only logged). */
  pin: PinOutcome | null
}

export interface IngestOptions {
  full?: boolean
  /** Limit the run to a single source. */
  only?: string
  /** Replace the collector registry (tests). */
  collectors?: Collector[]
  /** Replace the iumac mirror sync (tests). */
  syncIumac?: () => Promise<SyncResult>
  /** Collect quota samples + picker decisions (default: on unless `only` or `collectors` narrows the run). */
  accounts?: boolean
  /** Fetch the IU portal cost report (default: same condition as `accounts`). */
  portal?: boolean
  /** Replace the ssh scrape (tests). */
  portalFetch?: PortalFetcher
  /** Run the credit pass (Admin API cost + credit cycles): `true`, or its options (tests). Default: same condition as `accounts`. */
  credit?: boolean | CreditPassOptions
  /** Run the attribution repair pass (src/pg/repair.ts) at most hourly: `true`, or its options (tests). Default: same condition as `accounts`. */
  repair?: boolean | RepairOptions
  /** Refresh the stored usage.session_window_share (src/pg/window-share.ts): default same condition as `accounts`. */
  windowShare?: boolean
  /** Fit and store the weights of usage.session_week_share once a week: default same condition as `accounts`. */
  weekWeights?: boolean
  /** Store the hours this run's writes touched in the hourly cube (src/pg/cube.ts): default same condition as `accounts`. */
  cube?: boolean
  /** PUT the `claude-usage` pin to Iris (src/pin.ts): `true`, or its options (tests). Default: same condition as `accounts`. */
  pin?: boolean | PinOptions
  /** Receives a line when a collector or pass starts and one when it ends, so a killed run names where it stood. */
  progress?: (line: string) => void
}

/**
 * Run every available collector into Postgres. Each is isolated: an unavailable
 * source is skipped, and a thrown error is caught and recorded so one broken
 * source never aborts the others. Cursors and run bookkeeping live in
 * usage.collector_state.
 *
 * A collector may hand over its work in batches (claude-code does), each stored with its cursor. A run killed at jobrun's
 * 600 s deadline then resumes behind the last stored batch. A collector without batches restarts its scan from the old
 * cursor (the upsert is idempotent, so nothing is lost or doubled, the scan is only repeated).
 */
export async function runIngest(sql: SQL, opts: IngestOptions = {}): Promise<IngestSummary> {
  const registry = opts.collectors ?? allCollectors
  const targets = opts.only ? registry.filter((c) => c.source === opts.only) : registry

  if (opts.only && targets.length === 0) {
    throw new Error(`unknown source "${opts.only}"`)
  }

  // The stored session_env lines are the baseline of the hook-log lookups, so a
  // long-lived session keeps its lane and base_url after the log files are
  // pruned. The log scan itself stays lazy: nothing is read until the first
  // lookup, which lands after claude-code has synced the iumac mirror.
  useStoredSessionEnvs(await loadSessionEnvTable(sql))

  const progress = opts.progress ?? (() => {})
  const passSpan: PassSpan = (name, fn) => runPass(name, progress, fn)
  const iumacSync = once(opts.syncIumac ?? (() => syncIumac(log)))
  const results: SourceResult[] = []
  for (const c of targets) {
    progress(progressLine(c.source, 'start'))
    const result = await runOne(sql, c, opts, iumacSync)
    progress(formatSourceLine(result))
    results.push(result)
  }

  let quota = 0
  let picks = 0
  if (opts.accounts ?? (!opts.only && !opts.collectors)) {
    try {
      quota = await passSpan('quota', async (span) => {
        const added = await collectQuota(sql)
        span.setAttribute('usage.status', added === null ? 'skipped' : 'ok')
        return added ?? 0
      })
    } catch (err) {
      log.error(`claude-quota: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      picks = await passSpan('picks', async (span) => {
        const added = await collectPicks(sql, { full: opts.full })
        span.setAttribute('usage.status', 'ok')
        return added
      })
    } catch (err) {
      await recordPassError(sql, ACCOUNT_PICKS_SOURCE, err)
    }
  }

  // Last: a slow or hung portal scrape must never starve the record collectors.
  let portal = 0
  if (opts.portal ?? (!opts.only && !opts.collectors)) {
    try {
      portal = await passSpan('portal', async (span) => {
        const cells = await collectPortal(sql, { fetch: opts.portalFetch })
        span.setAttribute('usage.status', 'ok')
        return cells
      })
    } catch (err) {
      log.error(`iu-portal: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // After the collectors: it reads the gateway rows they (and the gateway) wrote, and a slow Admin API must not starve them.
  // The Admin API docs ask for at most hourly: the attempt time lives in usage.collector_state (`credit`, cursor), so the
  // 900 s ticks in between skip the pass. `credit` on the CLI is not throttled.
  const credit = opts.credit ?? (!opts.only && !opts.collectors)
  let creditResult: IngestSummary['credit'] = null
  if (credit) {
    try {
      await passSpan('credit', async (span) => {
        const last = await loadCursor(sql, CREDIT_SOURCE)
        if (last && Date.now() - Date.parse(last) < CREDIT_EVERY_MS) {
          log.info('credit: ran within the last hour, skipped')
          creditResult = 'throttled'
          span.setAttribute('usage.status', 'skipped')
        } else {
          const startedAt = new Date().toISOString()
          const done = await runCreditPass(sql, credit === true ? {} : credit)
          creditResult = done
          await saveState(sql, CREDIT_SOURCE, {
            cursor: startedAt,
            status: done.errors > 0 ? 'error' : 'ok',
            note: `platform_cost=${done.platformCost} cycles=${done.cycles} errors=${done.errors}`,
          })
          span.setAttribute('usage.status', done.errors > 0 ? 'error' : 'ok')
        }
      })
    } catch (err) {
      await recordPassError(sql, CREDIT_SOURCE, err)
    }
  }

  // After the collectors and the credit pass: it corrects the rows they (and the gateway) wrote. Hourly like the credit pass,
  // the attempt time lives in collector_state (`repair`); `repair` on the CLI is not throttled. A failure is logged, not fatal.
  const repair = opts.repair ?? (!opts.only && !opts.collectors)
  let repairResult: IngestSummary['repair'] = null
  if (repair) {
    try {
      await passSpan('repair', async (span) => {
        const last = await loadCursor(sql, REPAIR_SOURCE)
        if (last && Date.now() - Date.parse(last) < REPAIR_EVERY_MS) {
          log.info('repair: ran within the last hour, skipped')
          repairResult = 'throttled'
          span.setAttribute('usage.status', 'skipped')
        } else {
          const startedAt = new Date().toISOString()
          const done = await repairAttribution(sql, repair === true ? {} : repair)
          repairResult = done
          await saveState(sql, REPAIR_SOURCE, {
            cursor: startedAt,
            status: 'ok',
            note: `repo=${done.repo} workspace=${done.workspace} model=${done.model} issue=${done.issue} duplicates=${done.duplicates} gateway_sessions=${done.gatewaySessions}`,
          })
          span.setAttribute('usage.status', 'ok')
        }
      })
    } catch (err) {
      await recordPassError(sql, REPAIR_SOURCE, err)
    }
  }

  // The weekly fit (usage.week_weights): after the quota pass, which knows the accounts' plans. A failure keeps the
  // stored weights and the cursor, so the next run retries.
  if (opts.weekWeights ?? (!opts.only && !opts.collectors)) {
    try {
      await passSpan('week-weights', async (span) => {
        const last = await loadState(sql, WEEK_WEIGHTS_SOURCE)
        // A failed run retries at the next tick: its error state would otherwise stand (and fail `health`) for a week.
        if (
          last?.status === 'ok' &&
          last.cursor &&
          Date.now() - Date.parse(last.cursor) < WEEK_WEIGHTS_EVERY_MS
        ) {
          span.setAttribute('usage.status', 'skipped')
          return
        }
        const startedAt = new Date().toISOString()
        const stored = await storeWeekWeights(sql)
        await saveState(sql, WEEK_WEIGHTS_SOURCE, {
          cursor: startedAt,
          status: 'ok',
          note: `weights=${stored.length} rough=${stored.filter((w) => w.rough).length}`,
        })
        span.setAttribute('usage.status', 'ok')
      })
    } catch (err) {
      await recordPassError(sql, WEEK_WEIGHTS_SOURCE, err)
    }
  }

  // Last of the writers: the stored window share reads the records, quota samples and corrections of this run. It is rebuilt
  // from all history, so at most hourly (`--full` rebuilds it); a skipped run still writes its row (Argo reads its age).
  // A failure is logged and recorded, not fatal: the previous contents stay readable and the next run retries.
  if (opts.windowShare ?? (!opts.only && !opts.collectors)) {
    try {
      await passSpan('window-share', async (span) => {
        const last = await loadState(sql, WINDOW_SHARE_SOURCE)
        const fresh =
          !opts.full &&
          last?.status === 'ok' &&
          last.cursor !== null &&
          Date.now() - Date.parse(last.cursor) < WINDOW_SHARE_EVERY_MS
        if (fresh) {
          await saveState(sql, WINDOW_SHARE_SOURCE, { status: 'ok', note: last.note })
          span.setAttribute('usage.status', 'skipped')
          return
        }
        const startedAt = new Date().toISOString()
        const { rows } = await refreshWindowShare(sql)
        await saveState(sql, WINDOW_SHARE_SOURCE, {
          cursor: startedAt,
          status: 'ok',
          note: `rows=${rows}`,
        })
        span.setAttribute('usage.status', 'ok')
      })
    } catch (err) {
      await recordPassError(sql, WINDOW_SHARE_SOURCE, err)
    }
  }

  // After every writer of records (collectors, repair). A failure leaves the marks, so readers stay right and only slower.
  if (opts.cube ?? (!opts.only && !opts.collectors)) {
    try {
      await passSpan('cube', async (span) => {
        const { hours } = await refreshCube(sql)
        await saveState(sql, CUBE_SOURCE, { status: 'ok', note: `hours=${hours}` })
        span.setAttribute('usage.status', 'ok')
      })
    } catch (err) {
      await recordPassError(sql, CUBE_SOURCE, err)
    }
  }

  // Last pass: it reads the quota samples this run stored and talks to a service outside this host. A failure is
  // logged and never fails the run; it is not recorded in collector_state, so `health` stays about the data.
  const pin = opts.pin ?? (!opts.only && !opts.collectors)
  let pinResult: PinOutcome | null = null
  if (pin) {
    try {
      pinResult = await passSpan('pin', async (span) => {
        const done = await putPin(sql, pin === true ? {} : pin)
        span.setAttribute('usage.status', done === 'put' ? 'ok' : 'skipped')
        return done
      })
    } catch (err) {
      log.error(`pin: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  let unpriced: UnpricedModel[] = []
  try {
    unpriced = await unpricedByModel(sql, { recent: true })
  } catch (err) {
    log.error(`unpriced: ${err instanceof Error ? err.message : String(err)}`)
  }
  return {
    results,
    unpriced,
    quota,
    picks,
    portal,
    credit: creditResult,
    repair: repairResult,
    pin: pinResult,
  }
}

export interface EventBackfill {
  /** Distinct events the full scan emitted (a skill's call and size halves count once). */
  seen: number
  /** Rows inserted or changed in usage.session_events. */
  written: number
  byKind: Record<string, number>
}

/**
 * Backfill session events only: run the collector as a full scan (null cursor), discard its records, never touch its
 * saved cursor or run state, and upsert just its events. Idempotent and safe beside the ingest LaunchAgent (the events
 * upsert merges by id and writes only on change), unlike a restamp, which rewrites records and the cursor. It does not
 * sync the iumac mirror itself (two rsyncs over one directory race, and the agent keeps the mirror within 15 minutes):
 * the MacBook's history is whatever the last sync left on disk.
 */
export async function backfillEvents(
  sql: SQL,
  c: Collector,
  opts: { syncIumac?: () => Promise<SyncResult> } = {},
): Promise<EventBackfill> {
  const kinds = new Map<string, string>()
  let written = 0
  const store = async (events: SessionEvent[]): Promise<void> => {
    for (const e of events) kinds.set(e.eventId, e.kind)
    written += await upsertSessionEvents(sql, c.source, events)
  }
  const result = await c.collect({
    cursor: null,
    full: true,
    log,
    syncIumac:
      opts.syncIumac ??
      (async () => ({ ok: true, logsOk: true, codexOk: true, usageJsonlOk: true })),
    onBatch: (batch) => store(batch.events ?? []),
  })
  await store(result.events ?? [])
  const byKind: Record<string, number> = {}
  for (const kind of kinds.values()) byKind[kind] = (byKind[kind] ?? 0) + 1
  return { seen: kinds.size, written, byKind }
}

/**
 * One line per run, the last thing written to the log — a grep-able human
 * summary, not the liveness signal: the heartbeat reads the log's mtime, which
 * the per-source lines above already move. Fixed shape, one token per source:
 *
 *   run 2026-09-07T15:07:39.146Z status=ok claude-code=+12/40 hermes=+0/2413 … quota=+1 picks=+3 portal=+0 unpriced=0
 *
 * `+new/seen` mirrors the per-source lines above it; a skipped or errored
 * source shows its status instead of counts. `unpriced` is the row count with
 * `cost_source = 'none'` of the last 7 days (not just this run), without failed
 * calls and `<synthetic>` — a nonzero value means some model id has no price;
 * `make sources` has the per-model breakdown of all time.
 */
/** The credit pass's line for the ingest output (kept out of the run summary line, which tooling greps). */
export function formatCreditLine(credit: IngestSummary['credit']): string | null {
  if (credit === null) return null
  if (credit === 'throttled') return 'credit: skipped (ran within the last hour)'
  return `credit: platform_cost +${credit.platformCost} rows, credit_cycles ${credit.cycles} upserted, ${credit.errors} failed`
}

/** The repair pass's line for the ingest output. */
export function formatRepairLine(repair: IngestSummary['repair']): string | null {
  if (repair === null) return null
  if (repair === 'throttled') return 'repair: skipped (ran within the last hour)'
  return `repair: repo ${repair.repo}, workspace ${repair.workspace}, model ${repair.model}, issue ${repair.issue}, duplicates ${repair.duplicates}, gateway sessions ${repair.gatewaySessions}`
}

const UNPRICED_LINE_MODELS = 10

/**
 * The ingest output's unpriced breakdown: the heaviest few models and a count of the rest, so a
 * catalog gap of hundreds of ids does not print a multi-kilobyte line every run. `make sources`
 * has the full per-model list.
 */
export function formatUnpricedLine(unpriced: UnpricedModel[]): string | null {
  if (unpriced.length === 0) return null
  const shown = unpriced.slice(0, UNPRICED_LINE_MODELS).map((m) => `${m.model}=${m.rows}`)
  const rest = unpriced.length - shown.length
  const more = rest > 0 ? ` (+${rest} more models, \`make sources\` lists all)` : ''
  return `unpriced by model: ${shown.join(' ')}${more}`
}

export function formatRunSummary(summary: IngestSummary, now = new Date()): string {
  const status = summary.results.some((r) => r.status === 'error') ? 'error' : 'ok'
  const perSource = summary.results.map((r) =>
    r.status === 'ok' ? `${r.source}=+${r.newRows}/${r.processed}` : `${r.source}=${r.status}`,
  )
  const unpricedTotal = summary.unpriced.reduce((sum, m) => sum + m.rows, 0)
  return `run ${now.toISOString()} status=${status} ${perSource.join(' ')} quota=+${summary.quota} picks=+${summary.picks} portal=+${summary.portal} unpriced=${unpricedTotal}`
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null
  return () => (pending ??= fn())
}

/**
 * Write the hook-log session_env lines that are new or changed into
 * usage.session_env. Runs before each batch of a collector is written, so the
 * writer's billing / account lookups (read from the table) see the lines of the
 * batch it is about to write.
 */
async function persistSessionEnv(sql: SQL): Promise<void> {
  const changes = pendingSessionEnvs()
  if (changes.length === 0) return
  await upsertSessionEnv(sql, changes)
  markSessionEnvsPersisted(changes)
}

const progressLine = (name: string, state: string): string => `${name.padEnd(14)} ${state}`

/** A collector's result line for the ingest output. */
export function formatSourceLine(r: SourceResult): string {
  const detail = r.note ? ` (${r.note})` : ''
  return progressLine(
    r.source,
    `${r.status.padEnd(8)} +${r.newRows} new / ${r.processed} seen${detail}`,
  )
}

type PassSpan = <T>(name: string, fn: (span: Span) => Promise<T>) => Promise<T>

/**
 * One pass of a run as a `usage.pass` span, between its start and its end line; a throw inside reaches the span first,
 * then the caller's catch.
 */
async function runPass<T>(
  name: string,
  progress: (line: string) => void,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  progress(progressLine(name, 'start'))
  try {
    const result = await withSpan(
      'usage.pass',
      { attributes: { 'usage.pass.name': name }, recordException: false },
      fn,
    )
    progress(progressLine(name, 'done'))
    return result
  } catch (err) {
    progress(progressLine(name, 'error'))
    throw err
  }
}

async function runOne(
  sql: SQL,
  c: Collector,
  opts: IngestOptions,
  syncIumac: () => Promise<SyncResult>,
): Promise<SourceResult> {
  if (!c.available()) {
    return { source: c.source, status: 'skipped', processed: 0, newRows: 0, note: 'not present' }
  }

  let processed = 0
  let newRows = 0
  // The session lines first (the writer's lookups read them), the records before the events, the cursor (the caller's)
  // last: a failure in between repeats idempotent work and never skips any.
  const store = async (batch: CollectBatch): Promise<void> => {
    await persistSessionEnv(sql)
    const written = await upsertRecords(sql, c.source, batch.records, {
      defaultWorkspace: c.workspace ?? null,
    })
    processed += written.processed
    newRows += written.newRows
    await upsertSessionEvents(sql, c.source, batch.events ?? [])
  }

  try {
    // The span is inside the try: a throw reaches withSpan first (error.type, error status), then the catch stores it.
    return await withSpan(
      'usage.collector',
      { attributes: { 'usage.source': c.source }, recordException: false },
      async (span) => {
        try {
          const stored = await loadState(sql, c.source)
          const storedCursor = stored?.cursor ?? null
          const result = await c.collect({
            cursor: opts.full ? null : storedCursor,
            storedCursor,
            requested: opts.only === c.source,
            lastStatus: stored?.status ?? null,
            full: opts.full ?? false,
            log,
            syncIumac,
            onBatch: async (batch) => {
              await store(batch)
              await saveCursor(sql, c.source, batch.cursor)
            },
          })
          await store(result)

          const status = result.note && processed === 0 ? 'skipped' : 'ok'
          await saveState(sql, c.source, { cursor: result.cursor, status, note: result.note })
          span.setAttribute('usage.records.new', newRows)
          span.setAttribute('usage.records.seen', processed)
          span.setAttribute('usage.status', result.throttled ? 'skipped' : status)
          return { source: c.source, status, processed, newRows, note: result.note } as const
        } catch (err) {
          span.setAttribute('usage.status', 'error')
          throw err
        }
      },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log.error(`${c.source}: ${msg}`)
    // The stored cursor stays (behind the last stored batch): the next run retries from there. When Postgres itself is
    // the failure the bookkeeping write fails too; that must not escape and abort the collectors after this one.
    try {
      await saveState(sql, c.source, { status: 'error', note: msg })
    } catch (stateErr) {
      log.error(
        `${c.source}: could not record the error: ${stateErr instanceof Error ? stateErr.message : String(stateErr)}`,
      )
    }
    return { source: c.source, status: 'error', processed, newRows, note: msg }
  }
}
