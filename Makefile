.PHONY: help install repair restamp-claude-code backfill-events backfill-argo import-sqlite-state pg-migrate prices-sync prices-seed-history install-prices-agent uninstall-prices-agent install-report-agent uninstall-report-agent install-quota-agent uninstall-quota-agent report test budget iu-portal iu-portal-setup ingest backfill ingest-iumac stats quota window window-fit sources billing-audit typecheck format lint check deploy verify version install-agent uninstall-agent logs

LABEL := com.jkrumm.usage-tracker
PRICES_LABEL := com.jkrumm.usage-tracker-prices
REPORT_LABEL := com.jkrumm.usage-tracker-report
QUOTA_LABEL := com.jkrumm.usage-tracker-quota

# Tests: the Postgres suites choose their admin connection in src/pg/testing.ts (the unix socket of the mini's cluster,
# or USAGE_TEST_PG_URL / USAGE_TEST_PG_USER+PASSWORD over TCP); with none they skip visibly.
# ARGS (make test ARGS=src/prices) reaches the shell as an environment variable, never spliced into the command text.
# --parallel=4: 4 worker processes cut the suite from ~14 s to ~7 s (measured, 658 tests); every Postgres suite owns a random
# scratch database, so workers never share state. Raise it only with a measurement: the test slot is shared.
# --timeout 30000: many suites create and migrate a database inside their first test, past bun's 5 s default on a loaded host.
# JUnit: a factory slot sets FACTORY_JUNIT_DIR; only then does the run also write $(FACTORY_JUNIT_DIR)/usage-tracker.xml, so a red
# run names its failed tests. Unset, the run and its output are unchanged.
JUNIT = $(if $(FACTORY_JUNIT_DIR),--reporter=junit --reporter-outfile=$(FACTORY_JUNIT_DIR)/$(1).xml)
export ARGS
define RUN_TESTS
@bun test --parallel=4 --timeout 30000 $(call JUNIT,usage-tracker) $$ARGS
endef

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

install: ## Install dev dependencies
	bun install

ingest: ## Run incremental ingest across all sources
	bun run src/cli.ts ingest

backfill: ## Full re-scan of every source (ignores watermarks)
	bun run src/cli.ts ingest --full

ingest-iumac: ## Force-refresh the iumac mirror and run claude-code ingest only
	bun run src/cli.ts ingest --source claude-code

stats: ## Token + cost report (override: make stats BY=model SINCE=7; BY is source|model|model_class|billing|day|machine|lane|account|iu_key|repo|role|subagent_type|effort)
	bun run src/cli.ts stats $(if $(BY),--by $(BY)) $(if $(SINCE),--since $(SINCE))

reprice: ## Re-cost stored rows against the current prices (MODEL=<name>, DRYRUN=1 reports without writing; provider-reported rows are never touched)
	bun run src/cli.ts reprice $(if $(MODEL),--model $(MODEL)) $(if $(DRYRUN),--dry-run)

IU_PORTAL_DIR := .local/share/iu-portal/tool

budget: ## IU cap per key, rolling 30 days: portal vs tracked (KEY=<id>, MODEL=<name> for the day-by-day explain)
	bun run src/cli.ts budget $(if $(KEY),--key $(KEY)) $(if $(MODEL),--explain $(MODEL))

iu-portal: ## Fetch the IU portal cost report now from the portal API (every key, ignores the hourly throttle)
	bun run src/cli.ts iu-portal

iu-portal-setup: ## Install tools/iu-portal on the MacBook (the Tinycast latest.json refresh): a dialog there pulls it from the mini
	~/SourceRoot/dotfiles/scripts/ask-human.sh ask 'usage-tracker: install the iu-portal tool (API fetch for the Tinycast IU budget file) from the mini' --key usage-tracker-iu-portal-setup --cmd 'mkdir -p ~/$(IU_PORTAL_DIR) && rsync -a --delete --exclude node_modules --exclude "*.test.ts" --exclude fixture.ts mini:SourceRoot/usage-tracker/tools/iu-portal/ ~/$(IU_PORTAL_DIR)/'

quota: ## Claude account 5h/7d quota series + picker decisions (DAYS=7)
	bun run src/cli.ts quota $(if $(DAYS),--days $(DAYS))

window: ## Share of the Max 5h/7d windows (override: make window BY=lane DAYS=7 TOP=20 ACCOUNT=me; BY is session|lane|role|subagent_type|issue|repo|account|model)
	bun run src/cli.ts window $(if $(BY),--by $(BY)) $(if $(DAYS),--days $(DAYS)) $(if $(TOP),--top $(TOP)) $(if $(ACCOUNT),--account $(ACCOUNT))

window-fit: ## Measured weight of each model family on the Max windows, per plan and window (DAYS=7 ACCOUNT=me; STORE=1 stores this week's weights, DAYS only)
	bun run src/cli.ts window --fit $(if $(STORE),--store) $(if $(DAYS),--days $(DAYS)) $(if $(ACCOUNT),--account $(ACCOUNT))

sources: ## Per-collector status
	bun run src/cli.ts sources

repair: ## Recompute repo / workspace / model / issue_id and mark cutover duplicates (DRYRUN=1 rolls back and reports, FULL=1 covers every row, default the last 3 days)
	bun run src/cli.ts repair $(if $(DRYRUN),--dry-run) $(if $(FULL),--full)

billing-audit: ## Per-session claude-code billing check vs. the live hook log
	bun run src/cli.ts billing-audit $(if $(SINCE),--since $(SINCE)) $(if $(SESSION),--session $(SESSION))

typecheck: ## Type-check with bun check
	bun check --no-script

test: ## Run the test suite (Postgres suites need the local socket or USAGE_TEST_PG_URL)
	$(RUN_TESTS)

format: ## Format with bun fmt
	bun fmt --no-script .

lint: ## Lint with bun lint (type-aware)
	bun lint --no-script --type-aware .

check: ## All local validation: frozen install, pin compare, bun fmt, bun lint --type-aware, bun check, test suite
	@echo "==> install (bun install --frozen-lockfile)"
	@bun install --frozen-lockfile
	@echo "==> pins (basalt-config toolPins)"
	@bun node_modules/basalt-config/src/pins.ts
	@echo "==> format (bun fmt --check)"
	@bun fmt --no-script --check .
	@echo "==> lint (bun lint --type-aware)"
	@bun lint --no-script --type-aware .
	@echo "==> typecheck (bun check)"
	@bun check --no-script
	@echo "==> test"
	@$(RUN_TESTS)
	@echo "==> check passed"

backfill-argo: ## One-off history backfill of Argo's table + the SQLite archive into usage.records; INSERT-ONLY unless OVERWRITE=all|<sources> (refuses while the ingest agent is loaded, FORCE=1 overrides); DRYRUN=1, REUSE=1 keeps the dump, NOPROOF=1
	bun run scripts/backfill-argo.ts $(if $(DRYRUN),--dry-run) $(if $(REUSE),--reuse-dump) $(if $(NOPROOF),--no-proof) $(if $(OVERWRITE),--overwrite $(OVERWRITE)) $(if $(FORCE),--force)

restamp-claude-code: ## Re-scan the Claude Code transcripts so existing rows take the current attribution (effort, subagent sessions, role); costs fingerprinted before/after
	bun run scripts/restamp-claude-code.ts

backfill-events: ## Backfill compactions, skill loads and tool calls (usage.session_events) from a full transcript scan; writes no records, keeps the cursor, safe beside the LaunchAgent
	bun run scripts/restamp-claude-code.ts --events-only

import-sqlite-state: ## One-off import of the SQLite archive's state tables (cursors, session_env, quota, picks, portal) into usage.*
	bun run scripts/import-sqlite-state.ts

pg-migrate: ## Apply migrations/pg to the usage schema (USAGE_PG_URL, default role usage on shared)
	bun run src/cli.ts pg-migrate

prices-sync: ## Write usage.prices rows for aliased models whose catalog price changed
	bun run src/cli.ts prices-sync

prices-seed-history: ## One-off: seed usage.prices from LiteLLM's git history (SINCE=YYYY-MM-DD)
	bun run src/cli.ts prices-seed-history $(if $(SINCE),--since $(SINCE))

install-prices-agent: ## Install the daily prices-sync LaunchAgent, 04:20 (does not touch the ingest agent)
	bash launchd/install-prices-agent.sh

uninstall-prices-agent: ## Stop + remove the prices-sync LaunchAgent
	launchctl bootout gui/$$(id -u)/$(PRICES_LABEL) 2>/dev/null || true
	rm -f $$HOME/Library/LaunchAgents/$(PRICES_LABEL).plist $$HOME/.local/state/jobs/$(PRICES_LABEL).json
	@echo "removed $(PRICES_LABEL)"

report: ## Weekly "where the window went" report on stdout (override: make report WEEK=2026-W43 FORMAT=json; OUT=1 also writes the files Hermes delivers to ~/.local/share/usage-tracker/reports)
	bun run src/cli.ts report weekly $(if $(WEEK),--week $(WEEK)) $(if $(FORMAT),--format $(FORMAT)) $(if $(OUT),--out $$HOME/.local/share/usage-tracker/reports)

install-report-agent: ## Install the weekly report LaunchAgent, Monday 07:00 (writes ~/.local/share/usage-tracker/reports/<iso-week>.md; does not touch the other agents)
	bash launchd/install-report-agent.sh

uninstall-report-agent: ## Stop + remove the weekly report LaunchAgent
	launchctl bootout gui/$$(id -u)/$(REPORT_LABEL) 2>/dev/null || true
	rm -f $$HOME/Library/LaunchAgents/$(REPORT_LABEL).plist $$HOME/.local/state/jobs/$(REPORT_LABEL).json
	@echo "removed $(REPORT_LABEL)"

install-quota-agent: ## Install + start the 60 s quota-sample LaunchAgent (does not touch the other agents)
	bash launchd/install-quota-agent.sh

uninstall-quota-agent: ## Stop + remove the quota-sample LaunchAgent
	launchctl bootout gui/$$(id -u)/$(QUOTA_LABEL) 2>/dev/null || true
	rm -f $$HOME/Library/LaunchAgents/$(QUOTA_LABEL).plist $$HOME/.local/state/jobs/$(QUOTA_LABEL).json
	@echo "removed $(QUOTA_LABEL)"

install-agent: ## Install + start the 15-min ingest LaunchAgent
	bash launchd/install-agent.sh

deploy: install-agent install-quota-agent ## Ship the default branch: (re)install the ingest and quota LaunchAgents

verify: ## Probe the running LaunchAgents + source freshness (exit 0 = both loaded, log fresh, no stale source)
	@launchctl print gui/$$(id -u)/$(LABEL) >/dev/null 2>&1 || { echo "verify: $(LABEL) not loaded"; exit 1; }
	@launchctl print gui/$$(id -u)/$(QUOTA_LABEL) >/dev/null 2>&1 || { echo "verify: $(QUOTA_LABEL) not loaded"; exit 1; }
	@log="$$HOME/Library/Logs/usage-tracker.log"; \
	  [ -f "$$log" ] || { echo "verify: $$log missing"; exit 1; }; \
	  age=$$(( $$(date +%s) - $$(stat -f %m "$$log") )); \
	  [ "$$age" -le 1800 ] || { echo "verify: last output $${age}s old (limit 1800s)"; exit 1; }; \
	  echo "verify: $(LABEL) loaded, last output $${age}s ago"
	@bun run src/cli.ts health

version: ## Print the deployed commit sha: the LaunchAgent runs this checkout, so its HEAD (the factory checks a shipped commit against it)
	@git -C "$(CURDIR)" rev-parse HEAD

health: ## Fail when a source's newest row is older than its expected cadence
	bun run src/cli.ts health

uninstall-agent: ## Stop + remove the LaunchAgent
	launchctl bootout gui/$$(id -u)/$(LABEL) 2>/dev/null || true
	rm -f $$HOME/Library/LaunchAgents/$(LABEL).plist $$HOME/.local/state/jobs/$(LABEL).json
	@echo "removed $(LABEL)"

logs: ## Tail the last 50 lines of the LaunchAgent logs (~/Library/Logs, never /tmp)
	tail -n 50 $$HOME/Library/Logs/usage-tracker.log $$HOME/Library/Logs/usage-tracker.err
