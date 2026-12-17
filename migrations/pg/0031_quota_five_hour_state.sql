-- What a NULL five_hour_pct means. The CLI reports "no five-hour window is open", "the account has no five-hour limit"
-- and "not read" all as null; the collector tells them apart and stores it here.
--   open         a window is open: five_hour_pct is its percent
--   none         a session-limit account whose full endpoint answer carries a weekly window and no five-hour one
--   weekly_only  the plan has no five-hour limit at all (claude-account session_limit=false); permanent
--   unread       the five-hour figure was not read (a feed that omits it, a failed or non-endpoint read, an old CLI)
-- NULL: a row written before this column whose five_hour_pct is NULL; its meaning is not recoverable.
ALTER TABLE usage.quota_samples
  ADD COLUMN five_hour_state text CHECK (five_hour_state IN ('open', 'none', 'weekly_only', 'unread'));

UPDATE usage.quota_samples SET five_hour_state = 'open' WHERE five_hour_pct IS NOT NULL;
