# src layout

Paths are from the repo root.

- `src/cli.ts` — CLI entrypoint: `ingest`, `stats`, `quota`, `quota-sample`, `pin`, `iu-portal`, `budget`, `reprice`, `sources`, `health`,
  `billing-audit`, `window`, `credit`, `report weekly`, `repair`, `pg-migrate`, `prices-sync`, `prices-seed-history`.
- `src/ingest.ts` — the pipeline. One `connect()` (`src/pg/connect.ts`), each collector isolated, cursor and run
  bookkeeping in `usage.collector_state` (`src/pg/state.ts`: `loadCursor`, `loadState`, `saveState` writes cursor, last run, status and note, `saveCursor` the cursor alone after a batch;
  `sources` counts rows from `usage.records`), records through `upsertRecords`. Also drives the quota / picks / portal / credit passes.
- `src/collectors/<name>.ts` — one file per source, emits `UsageRecord`s; registered in `src/collectors/index.ts`.
- `src/claude-environments.ts` — the Claude Code environments with their own `CLAUDE_CONFIG_DIR` (the Big Step workbench): one
  transcript root each, the lane every record takes and the account its login belongs to. `docs/collectors.md` §Claude Code environments.
- `src/pg/` — `connect.ts`, `migrate.ts`, `cli.ts` (the Postgres commands); `writer.ts` (`upsertRecords`: records,
  sessions, cost via SQL), `sessions.ts`, `session-env.ts`, `state.ts`; `testing.ts` + `fixture.ts` (scratch-database
  harness). Migrations: `migrations/pg/NNNN_name.sql`, `make pg-migrate`. Shape and rules: `docs/usage-schema.md`.
- `src/credit/` — the credit pass (`index.ts` registry + secrets + `runCreditPass`, `admin-api.ts` Admin API cost fetch, `cycle.ts` cycle
  math): the Admin API's daily cost into `usage.platform_cost` (migration 0015) and the current + previous `usage.credit_cycles` with
  metered/reconciled/unspent. Run by `ingest` after the collectors, at most hourly (`collector_state` key `credit`), or `credit [--days N]` (never throttled; exit 1 on a failed account); `docs/usage-schema.md` §Credit pass.
- `src/models.ts` — model normalization, `classifyBilling`, `resolveAccount`, the hook-log `session_env` lookups
  (`getSessionLane`, `useStoredSessionEnvs`, `pendingSessionEnvs`) and the transcript-entrypoint lane map.
- `src/pg/events.ts` — `upsertSessionEvents`: compactions, skill loads and tool calls (`usage.session_events`, migration 0013; views
  `session_signals` / `lane_signals` hold the cache hit ratio and the counts), emitted by the claude-code collector in
  `CollectBatch.events`. See the "Session events" gotcha.
- `src/lane.ts` (`laneFor`), `src/repo.ts` — the pure lane and repo mappings the writer calls: `classifyRepo` (path, bare slug, session
  evidence, source owner, caller; renames and folds on every result), `normalizeRepo` (paths), `knownRepos` (directories under
  SourceRoot/IuRoot plus `RETIRED_REPOS`). See the "Repo attribution" gotcha.
- `src/pg/repair.ts` — `repairAttribution`: recomputes repo / workspace / model / issue_id of records and sessions from `project_raw`,
  `model_raw` and the transcripts, and marks the cutover duplicates; `make repair [DRYRUN=1] [FULL=1]`, run by `ingest` at most hourly
  (`collector_state` key `repair`). `src/pg/session-repo.ts` — the transcript evidence behind `usage.session_repo` (migration 0016).
- `src/pg/cube.ts` — `refreshCube`: stores the touched hours of the hourly cube behind Argo's Explore page (migration 0034, `docs/usage-schema.md` §Hourly cube), every ingest run after repair.
- `src/report.ts` — `stats`, `sources`, `health` staleness, the attribution guard, the capture guard (effort, cube parity) and the unpriced-Max-model guard, `unpricedByModel`, `billing-audit` over the `usage` schema.
- `src/window.ts` — `window`: the share of the Max 5 h / 7 d windows by session, lane, role, subagent type, issue, repo or
  account / model family over the `usage.window_attribution` / `session_window_share` views (migration 0011; rule and limits in
  `docs/usage-schema.md` §Window share; `session_window_share` is a materialized view since 0023, refreshed by `ingest` via
  `src/pg/window-share.ts`, at most hourly), `make window BY=lane`; the residual (window moved, no priced record) is printed. `src/window-fit.ts`:
  `window --fit` (`make window-fit`), the measured weight per model family and plan from the usage endpoint's readings only; also the weekly report's weights table.
  `src/week-weights.ts`: `window --fit --store` and ingest's weekly pass, the stored weights behind `usage.session_week_share` (percent of one Max week, migration 0042). `src/offers.ts`: the dated offers on the weekly window.
- `src/weekly.ts` — `report weekly [--week <iso>] [--format md|json] [--out <dir>]`: "where the window went" for one ISO week
  (verdict, window share by lane / role / subagent type, skill loads, cache ratio and compactions by lane, top sessions,
  numbered **findings** with a stable id `<rule>:<subject>` and their effect against the previous week); `make report`.
  Rules, thresholds and ranges: `docs/usage-schema.md` §Weekly report. `launchd/install-report-agent.sh` runs it Mondays
  07:00 and writes `~/.local/share/usage-tracker/reports/<iso-week>.{md,json}`; Hermes (`usage-weekly-report.py`, 07:30) delivers
  the file. `src/changes.ts` + `docs/finding-changes.json` record which change answers which finding id. See the "Weekly report" gotcha.
- `src/collectors/email-gateway.ts` — email-gateway's model calls, read from its `llm.*` OTel spans in the VPS ClickStack over
  `ssh vps`, at most hourly (`docs/collectors.md`).
- `src/iu-keys.ts` — the registry of IU API keys (`personal`, `athena-team`; ids, op:// refs, cap) and `resolveIuKey`,
  the one place that decides which key an IU row was billed to. See the "IU keys" gotcha.
- `src/collectors/iu-portal.ts`, `tools/iu-portal/` — IU's own cost report (the cap) from the portal API (`/api/checkCosts`) into
  `usage.iu_portal_cost` / `iu_portal_total`. See the "IU portal cost" gotcha.
- `src/collectors/claude-quota.ts`, `src/collectors/account-picks.ts` — not `records` sources: the Claude Max account
  quota series and the dotfiles picker's decisions (`usage.quota_samples` / `usage.account_picks`).
- `src/pin.ts` — the `claude-usage` pin in Iris: `ingest` PUTs one board last (a meters row per account with its 5 h and weekly window, then a
  weekly-percent line chart from `usage.quota_samples`), or `pin [--dry-run]` on the CLI. A failure is logged, never fatal; see `docs/collectors.md` §Iris pin.
- `src/collectors/athena-teamchat.ts` — Athena Teamchat's own spend from its Postgres (the team key's).
- `src/prices/` (`normalize.ts`, `cost.ts`, `sync.ts`, `history.ts`, `aliases.ts`, `store.ts`) — the effective-dated
  `usage.prices` table synced daily from LiteLLM (OpenRouter fallback) and the cost resolution that mirrors SQL
  `usage.compute_cost`: `make prices-sync`, `make prices-seed-history` (one-off), `make install-prices-agent` (daily
  04:20, `com.jkrumm.usage-tracker-prices`, separate from the ingest agent).
- `src/budget.ts` — `make budget`: the IU cap report (rolling 30 days per key, portal vs tracked per day and model,
  `--explain <model>`) over `usage.iu_portal_cost` / `iu_portal_total` and `usage.records` (`billing='api_key'`).
- `src/pace.ts` — `health`'s `pace:` spend warnings (never red; `docs/usage-schema.md` §Spend pace).
- `src/reprice.ts` — `make reprice`: one set-based `UPDATE usage.records ... FROM LATERAL usage.compute_cost(...)`.
- `docs/collectors.md` — per-collector mechanics and sharp edges.
