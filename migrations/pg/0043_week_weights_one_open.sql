-- One open weight per plan and family, and no range that ends before it starts: two matching rows would count every
-- record twice in usage.session_week_share.
CREATE UNIQUE INDEX week_weights_open ON usage.week_weights (account_kind, family) WHERE valid_to IS NULL;
ALTER TABLE usage.week_weights ADD CONSTRAINT week_weights_range CHECK (valid_to > valid_from);
