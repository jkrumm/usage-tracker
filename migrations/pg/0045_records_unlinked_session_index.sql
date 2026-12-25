-- The factory also reads the gateway records that carry a lead's key and have no session yet (the hourly repair links
-- them). No index fitted: that read opened every unlinked gateway record, and the set only grows with the gateway.
-- Not CONCURRENTLY: the runner applies each file in one transaction. Writers of usage.records wait for the build.
CREATE INDEX records_unlinked_session_idx ON usage.records ((lane_detail->>'session'))
  WHERE source = 'gateway' AND session_id IS NULL;
-- An expression has no statistics until the next analyze; without them the planner guesses its row count.
ANALYZE usage.records;
