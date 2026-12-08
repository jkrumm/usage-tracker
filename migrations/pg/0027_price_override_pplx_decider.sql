-- pplx-decider-v1-27b has no catalog key, so its rows without a provider-reported cost stayed unpriced.
-- The input rate is what the IU portal billed: $0.92 over 23.1M input tokens on 2026-12-03 and $0.39 over 9.7M on
-- 2026-12-04, both $0.04 per million. Output was 20,593 and 6,531 tokens on those days, so its rate moves nothing and
-- is set equal to input (an override cannot be 0). It fills the gap only: a catalog entry added later wins.
-- Forward-only: once applied, a correction is a new migration or a row with a later valid_from.

INSERT INTO usage.price_overrides
  (model, valid_from, input, output, supersedes_prices, reason)
VALUES
  ('pplx-decider-v1-27b', '2026-01-01T00:00:00Z', 0.04, 0.04, false,
   'IU portal cost: $0.92 over 23.1M input tokens (2026-12-03), $0.39 over 9.7M (2026-12-04), 0.04 per million input; output set equal; no catalog key; fills the gap only.');
