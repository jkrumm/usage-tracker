-- The first fill of the hourly cube (0034). Its own migration, so the triggers are committed and writers go on while 1.9
-- million records are summed: a write in between marks its hour, and that mark outlives this refresh.
INSERT INTO usage.hourly_dirty SELECT DISTINCT date_trunc('hour', ts, 'UTC') FROM usage.records;
SELECT usage.refresh_hourly();
ANALYZE usage.records_hourly;
