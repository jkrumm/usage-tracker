-- The factory finds the sessions of a Claude session id as split_part(source_session_id, ':', 1): the parent's row and
-- every '<id>:<agentId>' subagent row. Without this index each of those calls scans the whole table.
-- Not CONCURRENTLY: the runner applies each file in one transaction, and the build on this table is short.
CREATE INDEX sessions_claude_id_idx ON usage.sessions (split_part(source_session_id, ':', 1));
-- An expression has no statistics until the next analyze; without them the planner guesses its row count.
ANALYZE usage.sessions;
