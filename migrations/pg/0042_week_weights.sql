-- Usage in percent of a week. One unit for all accounts: one week of one Max account (an Ultra week is 2 of them).
-- Writer: src/week-weights.ts (`window --fit --store`, weekly from `ingest`); docs/usage-schema.md §Percent of a week.

-- The fit reads its own intervals since this migration (src/window-fit.ts: API readings only), its one reader.
DROP VIEW usage.window_quiet_intervals;

-- The plan of each Claude account, from `claude-account usage --json` (the quota pass keeps it current).
CREATE TABLE usage.account_plans (
  account    text        PRIMARY KEY,
  kind       text        NOT NULL,
  seen_at    timestamptz NOT NULL DEFAULT now()
);

-- pct_per_mtok: percent of one Max week per million weighted tokens at the normal rate. Inside [offer_from, offer_to)
-- the usage took offer_factor times that. error_pct: the far end of the 90 % interval, in percent of the estimate.
CREATE TABLE usage.week_weights (
  account_kind text             NOT NULL,
  family       text             NOT NULL,
  valid_from   timestamptz      NOT NULL,
  valid_to     timestamptz,
  pct_per_mtok double precision NOT NULL CHECK (pct_per_mtok > 0),
  error_pct    double precision NOT NULL,
  rough        boolean          NOT NULL,
  samples      integer          NOT NULL,
  measured_at  timestamptz      NOT NULL,
  offer_factor double precision,
  offer_from   timestamptz,
  offer_to     timestamptz,
  PRIMARY KEY (account_kind, family, valid_from)
);

-- Per session, UTC day and model. week_pct is what it took from a Max week (an offer applied), week_pct_normal the same
-- at the normal rate, the figure that compares across an offer. NULL, never zero, where a record has no weight.
-- The weighted tokens and the family rule mirror src/window-fit.ts.
CREATE VIEW usage.session_week_share AS
SELECT r.account,
       p.kind AS account_kind,
       r.session_id,
       (r.ts AT TIME ZONE 'UTC')::date AS day,
       r.model,
       f.family,
       CASE WHEN count(*) = count(w.pct_per_mtok) THEN
         sum(w.pct_per_mtok * t.mtok * CASE WHEN r.ts >= w.offer_from AND r.ts < w.offer_to THEN w.offer_factor ELSE 1 END)
       END AS week_pct,
       CASE WHEN count(*) = count(w.pct_per_mtok) THEN sum(w.pct_per_mtok * t.mtok) END AS week_pct_normal,
       bool_or(w.rough) AS rough
FROM usage.records_unique r
CROSS JOIN LATERAL (
  SELECT coalesce(substring(r.model from '^claude-([a-z]+)'), r.model, '(unknown)') AS family
) f
CROSS JOIN LATERAL (
  SELECT (r.input_tokens + 5 * (r.output_tokens + r.reasoning_tokens) + 1.25 * r.cache_write_5m_tokens
          + 2 * r.cache_write_1h_tokens + 0.1 * r.cache_read_tokens)::float8 / 1e6 AS mtok
) t
LEFT JOIN usage.account_plans p ON p.account = r.account
LEFT JOIN usage.week_weights w
  ON w.account_kind = p.kind AND w.family = f.family
 AND r.ts >= w.valid_from AND (w.valid_to IS NULL OR r.ts < w.valid_to)
WHERE r.billing = 'max'
GROUP BY r.account, p.kind, r.session_id, (r.ts AT TIME ZONE 'UTC')::date, r.model, f.family;

-- Read access for the software-factory's `factory` role (as 0022). The view runs with its owner's rights.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factory') THEN
    GRANT SELECT ON usage.week_weights, usage.session_week_share TO factory;
  ELSE
    RAISE NOTICE 'role factory does not exist: 0042 granted nothing';
  END IF;
END
$$;
