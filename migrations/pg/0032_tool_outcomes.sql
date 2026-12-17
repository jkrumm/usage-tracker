-- Tool call outcomes (docs/usage-schema.md §Session events). The result half of a `tool` event (event_id
-- `tool:<tool_use id>`, written by the collector from the `tool_result` block) merges into the call's row: `size_chars` =
-- characters of the result text, `detail` = `{outcome: 'ok'}` or `{outcome: 'error', kind}`. No result text is stored.
-- History is filled by `make backfill-events` (transcripts are deleted after 7 days).
--
-- The software-factory's `factory` role reads this view, not the table: the view runs with its owner's rights, so
-- session_events stays closed (as 0024 did for session_signals). Guarded on the role: a server without `factory` still
-- migrates. GRANT is idempotent.

CREATE VIEW usage.tool_outcomes AS
SELECT s.id AS session_id, e.source, e.source_session_id, s.lane, s.repo, s.issue_id, e.ts, e.name,
       e.detail->>'outcome' AS outcome, e.detail->>'kind' AS error_kind, e.size_chars
FROM usage.session_events e
JOIN usage.sessions s ON s.source = e.source AND s.source_session_id = e.source_session_id
WHERE e.kind = 'tool' AND e.detail ? 'outcome';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'factory') THEN
    GRANT USAGE ON SCHEMA usage TO factory;
    GRANT SELECT ON usage.tool_outcomes TO factory;
  ELSE
    RAISE NOTICE 'role factory does not exist: 0032 granted nothing; create the role first, then add a migration repeating this grant';
  END IF;
END
$$;
