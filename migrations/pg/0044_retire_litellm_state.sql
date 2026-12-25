-- The state row of the retired litellm collector, as 0029 did for others. Its records and sessions stay.
-- Apply this only after the code without the collector is live: every ingest of the older code writes the row again.
DELETE FROM usage.collector_state WHERE source = 'litellm';
