-- The Big Step workbench's Claude Code environment (src/claude-environments.ts) runs with its own CLAUDE_CONFIG_DIR and no
-- global hook, so its records take the lane booking-import-workbench from the collector. Adds that one value to the lane
-- CHECK of both tables; no row moves.
-- Both tables are locked first, in the writer's order (sessions before records), as 0014 does: the ALTERs take ACCESS
-- EXCLUSIVE locks, and taking them in the other order while an ingest holds sessions and waits for records would deadlock.
LOCK TABLE usage.sessions, usage.records IN ACCESS EXCLUSIVE MODE;

ALTER TABLE usage.records  DROP CONSTRAINT records_lane_check;
ALTER TABLE usage.records  ADD CONSTRAINT records_lane_check CHECK (lane IN (
  'interactive', 'wave_mother', 'lead', 'worker', 'fan_worker', 'subagent',
  'hermes', 'iris', 'agw_workflow', 'other', 'booking-import-workbench'));
ALTER TABLE usage.sessions DROP CONSTRAINT sessions_lane_check;
ALTER TABLE usage.sessions ADD CONSTRAINT sessions_lane_check CHECK (lane IN (
  'interactive', 'wave_mother', 'lead', 'worker', 'fan_worker', 'subagent',
  'hermes', 'iris', 'agw_workflow', 'other', 'booking-import-workbench'));
