-- The hourly cube behind Argo's Explore page (docs/usage-schema.md §Hourly cube): usage.records_unique summed per UTC hour
-- and every dimension a reader filters or groups by. 1.9 million records are about 90,000 rows, so any filter over any
-- range answers in milliseconds.
--
--   records_hourly  the stored sums, rebuilt an hour at a time by usage.refresh_hourly() (every ingest run)
--   hourly_dirty    an append-only log of hours a write touched, filled by statement triggers
--   records_cube    what readers select: the stored hours, plus the dirty ones summed live. Never behind the records.
--
-- Why a log and not one row per hour: a refresh deletes only the marks it can see. A writer whose transaction is still
-- open has its own invisible mark, which survives the refresh, so its hour is summed again. A shared row
-- (ON CONFLICT DO NOTHING) would be deleted under it and the write lost.

-- ── The model class ─────────────────────────────────────────────────────────────────────────────────────────────

-- The model without its version, date and release words: claude-sonnet-5-6 and claude-3-5-sonnet are claude-sonnet,
-- deepseek-v4.1-flash-1214 is deepseek-flash, hy4 is hy. NULL for no model and for Claude Code's <synthetic> placeholder.
CREATE FUNCTION usage.model_class(model text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN model IS NULL OR model = '' OR model = '<synthetic>' THEN NULL ELSE coalesce((
    SELECT nullif(string_agg(CASE WHEN n = 1 THEN regexp_replace(t, '^([a-z]+)[0-9][0-9.]*$', '\1') ELSE t END, '-' ORDER BY n), '')
    FROM regexp_split_to_table(split_part(lower(model), ':', 1), '[-_]') WITH ORDINALITY AS part(t, n)
    WHERE n = 1 OR (t <> '' AND t !~ '^[a-z]?[0-9]+(\.[0-9]+)*[a-z]?$' AND t NOT IN ('latest', 'preview', 'exp', 'experimental'))
  ), lower(model)) END
$$;

-- ── The tool vocabulary: a gateway caller and a factory team member get their own names ──────────────────────────

-- As 0021, but lane `other`: a gateway row is its caller's (argo, modelpick, mail-core, `oc` = opencode), where every one
-- of them read "gateway", and a Claude Code team session is the member (team-queue-manager -> queue-manager).
CREATE OR REPLACE FUNCTION usage.tool_of(source text, lane text, d jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE lane
    WHEN 'interactive' THEN 'interactive'
    WHEN 'lead' THEN 'lead'
    WHEN 'wave_mother' THEN 'lead'
    WHEN 'worker' THEN CASE WHEN d->>'role' IN ('reviewer', 'deep') THEN d->>'role' ELSE 'worker' END
    WHEN 'fan_worker' THEN CASE WHEN d->>'role' IN ('reviewer', 'deep') THEN d->>'role' ELSE 'worker' END
    WHEN 'subagent' THEN CASE WHEN coalesce(d->>'subagent_type', '') IN ('', 'unknown') THEN 'subagent' ELSE d->>'subagent_type' END
    WHEN 'hermes' THEN 'hermes'
    WHEN 'iris' THEN 'iris'
    WHEN 'agw_workflow' THEN CASE
      WHEN coalesce(d->>'workflow', '') = '' THEN CASE
        WHEN coalesce(d->>'caller', '') IN ('', 'agw', 'agw-opencode') THEN 'agw' ELSE d->>'caller' END
      WHEN d->>'workflow' IN ('review', 'review_ocr', 'verify') THEN 'review'
      WHEN d->>'workflow' IN ('research', 'research-gateway') THEN 'research'
      WHEN d->>'workflow' = 'podcast' OR d->>'workflow' LIKE 'podcast.%' THEN 'podcast'
      WHEN source IN ('audio-gateway', 'audio-gateway-vps', 'audio-proxy')
        THEN CASE WHEN d->>'step' LIKE 'podcast-%' THEN 'podcast' ELSE 'audio' END
      WHEN d->>'workflow' IN ('door.speech', 'door.transcriptions') THEN 'audio'
      WHEN d->>'workflow' IN ('ab', 'ab-judge', 'bench') OR d->>'workflow' LIKE 'eval.%' OR d->>'workflow' LIKE 'cap.eval.%' THEN 'eval'
      WHEN d->>'workflow' IN ('narrative', 'narrative-polish', 'overview') THEN 'narrative'
      WHEN d->>'workflow' IN ('litellm', 'agent-gateway-opencode', 'unknown') THEN 'agw'
      ELSE split_part(d->>'workflow', '.', 1)
    END
    WHEN 'other' THEN CASE source
      WHEN 'athena-teamchat' THEN 'teamchat'
      WHEN 'claude-code' THEN CASE WHEN d->>'raw' LIKE 'team-_%' THEN substr(d->>'raw', 6) ELSE 'headless' END
      WHEN 'gateway' THEN CASE coalesce(d->>'caller', '') WHEN '' THEN 'gateway' WHEN 'oc' THEN 'opencode' ELSE d->>'caller' END
      WHEN 'audio-gateway-mini' THEN 'audio'
      WHEN 'image-gen-gateway' THEN 'image'
      WHEN 'image-gateway' THEN 'image'
      ELSE source
    END
    ELSE lane
  END
$$;

-- ── The cube ────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE usage.records_hourly (
  hour               timestamptz NOT NULL,
  source             text NOT NULL,
  lane               text NOT NULL,
  tool               text NOT NULL,
  step               text,
  model              text,
  model_class        text,
  effort             text,
  repo               text,
  workspace          text,
  billing            text NOT NULL,
  account            text,
  api_key            text,
  machine            text,
  outcome            text NOT NULL,
  issue_id           text,
  calls              bigint NOT NULL,
  unpriced_calls     bigint NOT NULL,
  input_tokens       bigint NOT NULL,
  output_tokens      bigint NOT NULL,
  cache_read_tokens  bigint NOT NULL,
  cache_write_tokens bigint NOT NULL,
  reasoning_tokens   bigint NOT NULL,
  duration_ms        bigint NOT NULL,
  timed_calls        bigint NOT NULL,
  cost_usd           numeric NOT NULL
);
CREATE INDEX records_hourly_hour_idx ON usage.records_hourly (hour);

CREATE TABLE usage.hourly_dirty (hour timestamptz NOT NULL);

-- The one definition of an hour's sums, for the refresh and for the live half of the view. `unpriced_calls` counts the ok
-- calls that used tokens and have no price. `step` is the agw workflow's step. The gateway names the mini by its host name,
-- every other writer by its model name: one machine, one value.
CREATE FUNCTION usage.sum_hours(hours timestamptz[]) RETURNS SETOF usage.records_hourly
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT g.hour, g.source, g.lane, g.tool, g.step, g.model, usage.model_class(g.model), g.effort, g.repo, g.workspace,
         g.billing, g.account, g.api_key, g.machine, g.outcome, g.issue_id, g.calls, g.unpriced_calls, g.input_tokens,
         g.output_tokens, g.cache_read_tokens, g.cache_write_tokens, g.reasoning_tokens, g.duration_ms, g.timed_calls, g.cost_usd
  FROM (
    SELECT h.hour, r.source, r.lane, r.tool,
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
    FROM (SELECT DISTINCT unnest(hours) AS hour) h
    JOIN usage.records_unique r ON r.ts >= h.hour AND r.ts < h.hour + interval '1 hour'
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
  ) g
$$;

CREATE VIEW usage.records_cube AS
SELECT * FROM usage.records_hourly s
WHERE NOT EXISTS (SELECT 1 FROM usage.hourly_dirty d WHERE d.hour = s.hour)
UNION ALL
SELECT * FROM usage.sum_hours(ARRAY(SELECT DISTINCT hour FROM usage.hourly_dirty));

-- Rebuilds every hour marked dirty and returns how many. One at a time (advisory lock). Marks are deleted first and the
-- hours summed after, each statement on its own snapshot, so the sums hold at least the writes whose marks went.
CREATE FUNCTION usage.refresh_hourly() RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  hours timestamptz[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('usage.refresh_hourly'));
  WITH gone AS (DELETE FROM usage.hourly_dirty RETURNING hour)
  SELECT array_agg(DISTINCT hour) INTO hours FROM gone;
  IF hours IS NULL THEN RETURN 0; END IF;
  DELETE FROM usage.records_hourly WHERE hour = ANY(hours);
  INSERT INTO usage.records_hourly SELECT * FROM usage.sum_hours(hours);
  RETURN cardinality(hours);
END
$$;

-- ── The marks ───────────────────────────────────────────────────────────────────────────────────────────────────

-- SECURITY DEFINER: a writer needs no grant on the log. An update marks the old hour too (a corrected `ts` moves a row).
CREATE FUNCTION usage.mark_records_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO usage.hourly_dirty SELECT DISTINCT date_trunc('hour', ts, 'UTC') FROM new_rows;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO usage.hourly_dirty SELECT DISTINCT date_trunc('hour', ts, 'UTC') FROM old_rows;
  END IF;
  RETURN NULL;
END
$$;

-- A record marked as a copy leaves records_unique, and returns when its mark goes. A record deleted with its mark is
-- already covered by the trigger on records.
CREATE FUNCTION usage.mark_duplicates_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO usage.hourly_dirty
    SELECT DISTINCT date_trunc('hour', r.ts, 'UTC') FROM new_rows d JOIN usage.records r ON r.id = d.record_id;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO usage.hourly_dirty
    SELECT DISTINCT date_trunc('hour', r.ts, 'UTC') FROM old_rows d JOIN usage.records r ON r.id = d.record_id;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER records_dirty_insert AFTER INSERT ON usage.records
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_records_dirty();
CREATE TRIGGER records_dirty_update AFTER UPDATE ON usage.records
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_records_dirty();
CREATE TRIGGER records_dirty_delete AFTER DELETE ON usage.records
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_records_dirty();
CREATE TRIGGER duplicates_dirty_insert AFTER INSERT ON usage.record_duplicates
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_duplicates_dirty();
CREATE TRIGGER duplicates_dirty_update AFTER UPDATE ON usage.record_duplicates
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_duplicates_dirty();
CREATE TRIGGER duplicates_dirty_delete AFTER DELETE ON usage.record_duplicates
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION usage.mark_duplicates_dirty();

-- ── First fill ──────────────────────────────────────────────────────────────────────────────────────────────────

-- After the triggers, which hold the lock on records until this commits: no write falls between the two.
INSERT INTO usage.hourly_dirty SELECT DISTINCT date_trunc('hour', ts, 'UTC') FROM usage.records;
SELECT usage.refresh_hourly();
ANALYZE usage.records_hourly;
