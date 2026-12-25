-- One open weight per plan and family: two open rows would count every record twice in usage.session_week_share.
CREATE UNIQUE INDEX week_weights_open ON usage.week_weights (account_kind, family) WHERE valid_to IS NULL;
