-- A Claude Code duration was measured from a reply's own previous line, not from the line that asked for it: the median call
-- read as 37 ms. The collector measures the whole reply now, and a re-scan corrects what the transcripts still hold (7 days).
-- An older one cannot be told right from wrong, so the cube does not count it: usage.records keeps the stored value.

CREATE OR REPLACE FUNCTION usage.sum_hour(at timestamptz) RETURNS SETOF usage.records_hourly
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
           coalesce(sum(r.duration_ms) FILTER (WHERE r.source <> 'claude-code' OR r.ts >= '2026-12-16T00:00:00Z'), 0)::bigint AS duration_ms,
           count(r.duration_ms) FILTER (WHERE r.source <> 'claude-code' OR r.ts >= '2026-12-16T00:00:00Z') AS timed_calls,
           coalesce(sum(r.cost_usd), 0) AS cost_usd
    FROM usage.records_unique r
    WHERE r.ts >= at AND r.ts < at + interval '1 hour'
    GROUP BY 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
  ) g
$$;

UPDATE usage.records_hourly SET duration_ms = 0, timed_calls = 0
WHERE source = 'claude-code' AND hour < '2026-12-16T00:00:00Z' AND timed_calls > 0;
