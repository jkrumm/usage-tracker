import type { SQL } from 'bun'
import { OFFERS, type Offer } from './offers.ts'
import { fitWeights } from './window-fit.ts'

// The stored weights behind usage.session_week_share (migration 0042): the weekly-window fit per plan and model family,
// in percent of one Max week per million weighted tokens at the normal rate. docs/usage-schema.md §Percent of a week.

/** A week of one account of the plan, in weeks of a Max account. A plan not listed fails the store. */
export const WEEK_UNITS: Readonly<Record<string, number>> = { max: 1, ultra: 2 }
/** The trailing period one fit reads. */
export const FIT_DAYS = 56
/** A family with tokens in fewer 3 h bins than this keeps its previous weight. */
export const MIN_SAMPLES = 40
/** An interval further than this from the estimate, in percent of it, marks the weight rough. */
export const ROUGH_ERROR_PCT = 25

export interface StoredWeight {
  accountKind: string
  family: string
  pctPerMtok: number
  errorPct: number
  rough: boolean
  samples: number
}

/**
 * Fit the trailing `days` and store one row per plan and family that has enough samples, closing the row before it. The
 * first row of a family also covers the period it was measured on, so the weeks behind it have a figure.
 */
export async function storeWeekWeights(
  sql: SQL,
  opts: {
    now?: Date
    days?: number | undefined
    resamples?: number | undefined
    offers?: readonly Offer[] | undefined
  } = {},
): Promise<StoredWeight[]> {
  const offers = opts.offers ?? OFFERS
  return sql.begin('ISOLATION LEVEL REPEATABLE READ', async (tx) => {
    // One store at a time (ingest and the CLI may meet). Taken before the first read, so the second one sees the first's rows.
    await tx`LOCK TABLE usage.week_weights IN SHARE ROW EXCLUSIVE MODE`
    // The clock is read under the lock, so the stamps follow the order the stores commit in.
    const now = opts.now ?? new Date()
    const from = new Date(now.getTime() - (opts.days ?? FIT_DAYS) * 86_400_000)
    // A plan spelled another way (the CLI renamed it) would leave its accounts without a figure and say nothing.
    const plans = (await tx`SELECT DISTINCT kind FROM usage.account_plans`) as { kind: string }[]
    const unknown = plans.map((p) => p.kind).filter((k) => !Object.hasOwn(WEEK_UNITS, k))
    if (unknown.length > 0)
      throw new Error(`no week size for plan ${unknown.join(', ')}: add it to WEEK_UNITS`)
    const rows = await fitWeights(tx, {
      from,
      to: now,
      resamples: opts.resamples,
      offers,
    })
    const stored: StoredWeight[] = []
    for (const r of rows) {
      const units = WEEK_UNITS[r.account]
      const { ptsPerMtok: pts, low, high } = r
      if (r.win !== 'seven_day' || units === undefined || r.samples < MIN_SAMPLES) continue
      if (pts === null || pts <= 0 || low === null || high === null) continue
      const errorPct = (Math.max(pts - low, high - pts) / pts) * 100
      const w: StoredWeight = {
        accountKind: r.account,
        family: r.family,
        pctPerMtok: pts * units,
        errorPct,
        rough: errorPct > ROUGH_ERROR_PCT,
        samples: r.samples,
      }
      const open = await tx`
        UPDATE usage.week_weights SET valid_to = ${now.toISOString()}
        WHERE account_kind = ${w.accountKind} AND family = ${w.family} AND valid_to IS NULL
        RETURNING valid_from`
      const validFrom = open.length > 0 ? now : from
      // The latest offer this row's validity can reach.
      const offer = offers.filter((o) => o.to > validFrom).at(-1)
      await tx`
        INSERT INTO usage.week_weights (account_kind, family, valid_from, pct_per_mtok, error_pct, rough, samples,
                                        measured_at, offer_factor, offer_from, offer_to)
        VALUES (${w.accountKind}, ${w.family}, ${validFrom.toISOString()}, ${w.pctPerMtok}, ${w.errorPct}, ${w.rough},
                ${w.samples}, ${now.toISOString()}, ${offer?.factor ?? null}, ${offer?.from.toISOString() ?? null},
                ${offer?.to.toISOString() ?? null})`
      stored.push(w)
    }
    return stored
  })
}

export const formatStored = (rows: StoredWeight[]): string =>
  rows.length === 0
    ? 'stored no weight: no plan and family has enough samples'
    : [
        'stored, in percent of one Max week per weighted Mtok at the normal rate:',
        ...rows.map(
          (r) =>
            `  ${r.accountKind} ${r.family}: ${r.pctPerMtok.toFixed(3)} (error ${r.errorPct.toFixed(0)} %${r.rough ? ', rough' : ''}, ${r.samples} bins)`,
        ),
      ].join('\n')
