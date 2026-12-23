-- session_signals and lane_signals have no reasoning column: since 0040 split Claude Code's thinking out of
-- output_tokens, their output_tokens (the model's whole output) adds reasoning_tokens. Otherwise as 0024; CREATE OR
-- REPLACE keeps the grants.

CREATE OR REPLACE VIEW usage.session_signals AS
SELECT s.id AS session_id, s.source, s.source_session_id, s.lane, s.account, s.repo, s.issue_id, s.effort,
       s.parent_session_id, s.first_ts, s.last_ts,
       r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_5m_tokens, r.cache_write_1h_tokens,
       r.cache_read_tokens::float8
         / nullif(r.input_tokens + r.cache_read_tokens + r.cache_write_5m_tokens + r.cache_write_1h_tokens, 0) AS cache_hit_ratio,
       e.compactions, e.skill_calls, e.skill_chars, e.tool_calls
FROM usage.sessions s
CROSS JOIN LATERAL (
  SELECT coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
         coalesce(sum(output_tokens + reasoning_tokens), 0)::bigint AS output_tokens,
         coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens,
         coalesce(sum(cache_write_5m_tokens), 0)::bigint AS cache_write_5m_tokens,
         coalesce(sum(cache_write_1h_tokens), 0)::bigint AS cache_write_1h_tokens
  FROM usage.records_unique WHERE session_id = s.id
) r
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE kind = 'compaction')::int AS compactions,
         count(*) FILTER (WHERE kind = 'skill')::int AS skill_calls,
         coalesce(sum(size_chars) FILTER (WHERE kind = 'skill'), 0)::bigint AS skill_chars,
         count(*) FILTER (WHERE kind = 'tool')::int AS tool_calls
  FROM usage.session_events WHERE source = s.source AND source_session_id = s.source_session_id
) e;

CREATE OR REPLACE VIEW usage.lane_signals AS
WITH rec AS (
  SELECT source, lane, (ts AT TIME ZONE 'UTC')::date AS day,
         sum(input_tokens)::bigint AS input_tokens, sum(output_tokens + reasoning_tokens)::bigint AS output_tokens,
         sum(cache_read_tokens)::bigint AS cache_read_tokens,
         sum(cache_write_5m_tokens)::bigint AS cache_write_5m_tokens,
         sum(cache_write_1h_tokens)::bigint AS cache_write_1h_tokens
  FROM usage.records_unique
  GROUP BY 1, 2, 3
),
ev AS (
  SELECT e.source, s.lane, (e.ts AT TIME ZONE 'UTC')::date AS day,
         count(*) FILTER (WHERE e.kind = 'compaction')::int AS compactions,
         count(*) FILTER (WHERE e.kind = 'skill')::int AS skill_calls,
         coalesce(sum(e.size_chars) FILTER (WHERE e.kind = 'skill'), 0)::bigint AS skill_chars
  FROM usage.session_events e
  JOIN usage.sessions s ON s.source = e.source AND s.source_session_id = e.source_session_id
  WHERE e.kind IN ('compaction', 'skill')
  GROUP BY 1, 2, 3
)
SELECT coalesce(rec.source, ev.source) AS source, coalesce(rec.lane, ev.lane) AS lane, coalesce(rec.day, ev.day) AS day,
       coalesce(rec.input_tokens, 0) AS input_tokens, coalesce(rec.output_tokens, 0) AS output_tokens,
       coalesce(rec.cache_read_tokens, 0) AS cache_read_tokens,
       coalesce(rec.cache_write_5m_tokens, 0) AS cache_write_5m_tokens,
       coalesce(rec.cache_write_1h_tokens, 0) AS cache_write_1h_tokens,
       rec.cache_read_tokens::float8
         / nullif(rec.input_tokens + rec.cache_read_tokens + rec.cache_write_5m_tokens + rec.cache_write_1h_tokens, 0) AS cache_hit_ratio,
       coalesce(ev.compactions, 0) AS compactions, coalesce(ev.skill_calls, 0) AS skill_calls,
       coalesce(ev.skill_chars, 0) AS skill_chars
FROM rec
FULL JOIN ev ON ev.source = rec.source AND ev.lane = rec.lane AND ev.day = rec.day;
