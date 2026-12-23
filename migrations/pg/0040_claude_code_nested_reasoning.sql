-- Claude Code's thinking_tokens are nested inside output_tokens, but the collector stored output_tokens whole next to
-- reasoning_tokens, so the thinking counted twice, in tokens and (compute_cost adds reasoning to output) in cost.
-- Splits the stored rows as the collector does now. A row it wrote since carries raw.nestedReasoningSplit and is left
-- alone. Cost is not touched here: run `make reprice` after this.
UPDATE usage.records
SET output_tokens = greatest(output_tokens - reasoning_tokens, 0),
    raw = coalesce(raw, '{}'::jsonb) || '{"nestedReasoningSplit": true}'::jsonb,
    ingested_at = now()
WHERE source = 'claude-code' AND reasoning_tokens > 0 AND NOT coalesce(raw ? 'nestedReasoningSplit', false);
