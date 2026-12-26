-- Stale cached percentages (docs/usage-schema.md §Window share). Sessions report the percentage they cached, so one
-- account's series flaps (88, 72, 88) and every bounce up counted as usage again. window_readings is now the one place
-- that decides which readings count: the usage endpoint's own (source 'oauth') are anchors and stand as they are; any
-- other reading counts only where it fits between the anchors around it, and the series between two anchors never
-- falls. window_intervals and window_quiet_intervals pair these readings (0012's and 0026's pairing, unchanged).
CREATE VIEW usage.window_readings AS
WITH readings AS (
  -- A reading taken after its window ended says nothing about it. At one instant the endpoint's row wins.
  SELECT DISTINCT ON (q.account, v.win, q.sampled_at)
         q.account, v.win, v.len, q.sampled_at, v.pct, v.resets_at, q.source IS NOT DISTINCT FROM 'oauth' AS anchor
  FROM usage.quota_samples q
  CROSS JOIN LATERAL (VALUES
    ('five_hour', q.five_hour_pct, q.five_hour_resets_at, interval '5 hours'),
    ('seven_day', q.seven_day_pct, q.seven_day_resets_at, interval '7 days')
  ) AS v(win, pct, resets_at, len)
  WHERE v.pct IS NOT NULL AND v.resets_at IS NOT NULL AND q.sampled_at < v.resets_at
  ORDER BY q.account, v.win, q.sampled_at, q.source IS NOT DISTINCT FROM 'oauth' DESC, q.machine
),
numbered AS (
  -- behind_k names the anchor at or before a reading, ahead_k the one at or after it. Window functions, not a join of
  -- the anchors: the planner estimates a CTE join at one row and nests loops over every reading.
  SELECT *,
         count(*) FILTER (WHERE anchor) OVER (PARTITION BY account, win ORDER BY sampled_at) AS behind_k,
         count(*) FILTER (WHERE anchor) OVER (PARTITION BY account, win ORDER BY sampled_at DESC) AS ahead_k
  FROM readings
),
behind AS (
  -- Each group's first row is its anchor; group 0 has none.
  SELECT *,
         CASE WHEN behind_k > 0 THEN first_value(pct) OVER b END AS behind_pct,
         CASE WHEN behind_k > 0 THEN first_value(resets_at) OVER b END AS behind_resets
  FROM numbered
  WINDOW b AS (PARTITION BY account, win, behind_k ORDER BY sampled_at)
),
bounded AS (
  SELECT *,
         -- The endpoint fell inside one window: the provider reset it between the two anchors.
         coalesce(abs(extract(epoch FROM ahead_resets - behind_resets)) <= 60 AND ahead_pct < behind_pct, false)
           AS reset_between
  FROM (
    SELECT *,
           CASE WHEN ahead_k > 0 THEN first_value(pct) OVER a END AS ahead_pct,
           CASE WHEN ahead_k > 0 THEN first_value(resets_at) OVER a END AS ahead_resets
    FROM behind
    WINDOW a AS (PARTITION BY account, win, ahead_k ORDER BY sampled_at DESC)
  ) x
),
kept AS (
  SELECT *, reset_between AND NOT anchor AS after_reset,
         -- resets_at to the minute: the statusline jitters it by a second.
         date_trunc('minute', resets_at + interval '30 seconds') AS window_end
  FROM bounded
  WHERE anchor OR (
    -- not below the anchor behind (or a later window than its)
    (behind_resets IS NULL OR reset_between
       OR (abs(extract(epoch FROM resets_at - behind_resets)) <= 60 AND pct >= behind_pct)
       OR extract(epoch FROM resets_at - behind_resets) > 60)
    -- and not above the anchor ahead (or an earlier window than its)
    AND (ahead_resets IS NULL
       OR (abs(extract(epoch FROM resets_at - ahead_resets)) <= 60 AND pct <= ahead_pct)
       OR extract(epoch FROM ahead_resets - resets_at) > 60)
  )
)
SELECT account, win, len, sampled_at,
       max(pct) OVER (PARTITION BY account, win, behind_k, after_reset, window_end ORDER BY sampled_at) AS pct,
       resets_at
FROM kept;

CREATE OR REPLACE VIEW usage.window_intervals AS
WITH paired AS (
  SELECT account, win, len, sampled_at AS to_at, pct, resets_at,
         lag(sampled_at) OVER w AS prev_at, lag(pct) OVER w AS prev_pct, lag(resets_at) OVER w AS prev_resets_at
  FROM usage.window_readings
  WINDOW w AS (PARTITION BY account, win ORDER BY sampled_at)
),
deltas AS (
  SELECT account, win, to_at,
         abs(extract(epoch FROM resets_at - prev_resets_at)) > 60 AS fresh_window,
         CASE WHEN abs(extract(epoch FROM resets_at - prev_resets_at)) > 60
              THEN greatest(prev_at, least(resets_at - len, to_at)) ELSE prev_at END AS from_at,
         CASE WHEN abs(extract(epoch FROM resets_at - prev_resets_at)) > 60
              THEN pct ELSE greatest(pct - prev_pct, 0) END AS delta_pct
  FROM paired
  WHERE prev_at IS NOT NULL
)
SELECT d.account, d.win, d.from_at, d.to_at, d.delta_pct, d.fresh_window,
       coalesce(r.cost, 0) AS records_cost, coalesce(r.n, 0) AS records_n
FROM deltas d
LEFT JOIN LATERAL (
  SELECT sum(cost_usd) AS cost, count(*) AS n
  FROM usage.records
  WHERE billing = 'max' AND account = d.account AND ts > d.from_at AND ts <= d.to_at
) r ON true
WHERE d.delta_pct > 0;

CREATE OR REPLACE VIEW usage.window_quiet_intervals AS
WITH paired AS (
  SELECT account, win, len, sampled_at AS to_at, pct, resets_at,
         lag(sampled_at) OVER w AS prev_at, lag(pct) OVER w AS prev_pct, lag(resets_at) OVER w AS prev_resets_at
  FROM usage.window_readings
  WINDOW w AS (PARTITION BY account, win ORDER BY sampled_at)
),
deltas AS (
  SELECT account, win, to_at,
         CASE WHEN abs(extract(epoch FROM resets_at - prev_resets_at)) > 60
              THEN greatest(prev_at, least(resets_at - len, to_at)) ELSE prev_at END AS from_at,
         CASE WHEN abs(extract(epoch FROM resets_at - prev_resets_at)) > 60
              THEN pct ELSE greatest(pct - prev_pct, 0) END AS delta_pct
  FROM paired
  WHERE prev_at IS NOT NULL
)
SELECT account, win, from_at, to_at FROM deltas WHERE delta_pct = 0;
