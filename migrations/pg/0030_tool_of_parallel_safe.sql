-- usage.tool_of was created PARALLEL UNSAFE, the CREATE FUNCTION default. The planner checks that on the view's query
-- before it inlines the function, so every query on usage.records_unique ran single-process, also one that never reads
-- `tool`. The function is a pure CASE over its arguments.
--
-- A later CREATE OR REPLACE FUNCTION resets the attribute: it must say PARALLEL SAFE itself.

ALTER FUNCTION usage.tool_of(text, text, jsonb) PARALLEL SAFE;
