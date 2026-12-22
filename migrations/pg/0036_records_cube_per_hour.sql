-- A read of usage.records_cube summed every hour still marked, also the ones outside its range: after a full repair (600 hours)
-- a seven-day question took 17 s, and with nothing marked the empty join still cost 300 ms. usage.sum_hours(hours[]) is a
-- function scan the planner cannot look into. usage.sum_hour(hour), called once per marked hour, is inlined: the range
-- reaches it, and each hour is one lookup in the ts index. Same columns, same rows, still the one definition of the sums.

CREATE FUNCTION usage.sum_hour(at timestamptz) RETURNS SETOF usage.records_hourly
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT g.hour, g.source, g.lane, g.tool, g.step, g.model, usage.model_class(g.model), g.effort, g.repo, g.workspace,
         g.billing, g.account, g.api_key, g.machine, g.outcome, g.issue_id, g.calls, g.unpriced_calls, g.input_tokens,
         g.output_tokens, g.cache_read_tokens, g.cache_write_tokens, g.reasoning_tokens, g.duration_ms, g.timed_calls, g.cost_usd
  FROM (
    SELECT at AS hour, r.source, r.lane, r.tool,
           CASE WHEN r.lane = 'agw_workflow' THEN nullif(r.lane_detail->>'step', '') END AS step,
           nullif(r.model, '') AS model, nullif(r.effort, '') AS effort, r.repo, r.workspace, r.billing, r.account, r.api_key,
           CASE r.machine WHEN 'mini' THEN 'Mac mini (M2 Pro)' ELSE r.machine END AS machine,
           r.outcome, r.issue_id,
           count(*) AS calls,
           count(*) FILTER (WHERE r.cost_usd IS NULL AND r.outcome = 'ok' AND r.input_tokens + r.output_tokens > 0) AS unpriced_calls,
           sum(r.input_tokens)::bigint AS input_tokens,
           sum(r.output_tokens)::bigint AS output_tokens,
           sum(r.cache_read_tokens)::bigint AS cache_read_tokens,
           sum(r.cache_write_5m_tokens + r.cache_write_1h_tokens)::bigint AS cache_write_tokens,
           sum(r.reasoning_tokens)::bigint AS reasoning_tokens,
           coalesce(sum(r.duration_ms), 0)::bigint AS duration_ms,
           count(r.duration_ms) AS timed_calls,
           coalesce(sum(r.cost_usd), 0) AS cost_usd
    FROM usage.records_unique r
    WHERE r.ts >= at AND r.ts < at + interval '1 hour'
    GROUP BY 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
  ) g
$$;

CREATE OR REPLACE VIEW usage.records_cube AS
SELECT * FROM usage.records_hourly s
WHERE NOT EXISTS (SELECT 1 FROM usage.hourly_dirty d WHERE d.hour = s.hour)
UNION ALL
SELECT live.* FROM (SELECT DISTINCT hour FROM usage.hourly_dirty) d CROSS JOIN LATERAL usage.sum_hour(d.hour) live;

CREATE OR REPLACE FUNCTION usage.refresh_hourly() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  hours timestamptz[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('usage.refresh_hourly'));
  WITH gone AS (DELETE FROM usage.hourly_dirty RETURNING hour)
  SELECT array_agg(DISTINCT hour) INTO hours FROM gone;
  IF hours IS NULL THEN RETURN 0; END IF;
  DELETE FROM usage.records_hourly WHERE hour = ANY(hours);
  INSERT INTO usage.records_hourly SELECT live.* FROM unnest(hours) AS h(hour) CROSS JOIN LATERAL usage.sum_hour(h.hour) live;
  RETURN cardinality(hours);
END
$$;

DROP FUNCTION usage.sum_hours(timestamptz[]);
