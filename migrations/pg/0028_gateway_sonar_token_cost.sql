-- IU bills sonar by tokens. The gateway stores the vendor's list price (with the search fee) as the reported cost and
-- writes straight to Postgres, past the writer rule (IGNORE_REPORTED_COST in src/pg/writer.ts), so the same rule lives
-- here for its rows. A BEFORE INSERT trigger also covers its upserts: ON CONFLICT DO UPDATE sees the changed row as
-- EXCLUDED. The agent-workflows sonar rows with a reported cost are history and stay as stored.
-- The trigger comes first: it blocks other writers until this transaction commits, so no row slips past the UPDATE.

CREATE FUNCTION usage.price_gateway_sonar_from_tokens()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.cost_reported_usd := NULL;
  SELECT c.cost_usd, c.cost_source, c.price_id
    INTO NEW.cost_usd, NEW.cost_source, NEW.price_id
    FROM usage.compute_cost(NEW.model, NEW.ts, NEW.input_tokens, NEW.output_tokens, NEW.cache_read_tokens,
      NEW.cache_write_5m_tokens, NEW.cache_write_1h_tokens, NEW.reasoning_tokens, NEW.grain, NULL) c;
  RETURN NEW;
END $$;

CREATE TRIGGER records_gateway_sonar_token_cost
  BEFORE INSERT ON usage.records
  FOR EACH ROW WHEN (NEW.source = 'gateway' AND NEW.model = 'sonar')
  EXECUTE FUNCTION usage.price_gateway_sonar_from_tokens();

UPDATE usage.records r
SET cost_reported_usd = NULL,
    (cost_usd, cost_source, price_id) = (
      SELECT c.cost_usd, c.cost_source, c.price_id
      FROM usage.compute_cost(r.model, r.ts, r.input_tokens, r.output_tokens, r.cache_read_tokens,
        r.cache_write_5m_tokens, r.cache_write_1h_tokens, r.reasoning_tokens, r.grain, NULL) c
    ),
    ingested_at = now()
WHERE r.source = 'gateway' AND r.model = 'sonar' AND r.cost_reported_usd IS NOT NULL;
