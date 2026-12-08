-- The state rows of collectors that no longer exist. `sources` lists every key of collector_state, so they
-- read as live sources. Bookkeeping only: records and sessions of those sources stay.
DELETE FROM usage.collector_state WHERE source IN (
  'agent-gateway-iu', 'agent-gateway-opencode', 'agent-gateway-sessions',
  'audio-gateway', 'audio-gateway-vps', 'research-gateway', 'modelpick'
);
