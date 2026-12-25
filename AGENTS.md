# usage-tracker

Token and cost telemetry for every AI tool I run, ingested into the Postgres `usage` schema (database `shared` on
the mini, role `usage`). One normalized `usage.records` table, effective-dated prices in SQL, one CLI. Collectors are
dumb: they emit tokens and ids only. Model normalization, billing classification, sessions and pricing live
centrally in the writer (`src/pg/writer.ts`, `usage.compute_cost`; the claude-code collector stamps only the lane label, `laneFor` maps it), so a new source never re-implements them. A
LaunchAgent runs `ingest` every 900 s; the dashboard and APIs read the same schema. There is no staging store and no
push step.

## Layout

- `src/`: the pipeline, collectors, writer, prices and reports. Before changing anything under `src/`, Read `src/AGENTS.md`.
- `launchd/install-agent.sh` — renders and (re)loads the LaunchAgent; `launchd/reload-lib.sh` (sourced by every installer) waits out the async `bootout` and retries `bootstrap`.
- Backfill scripts and archive state import: see the backfill gotcha in `docs/gotchas/ingest-and-reports.md`.

## Validate

`make check` runs a frozen-lockfile `bun install`, the `basalt-config` pin compare (`package.json` tool versions equal its `toolPins`), `bun fmt --check`, `bun lint --type-aware`,
`bun check` and then `bun test`. `bun run format`
fixes formatting. `.oxlintrc.json` extends basalt-config's oxlint base; its own switches are `unicorn/no-array-sort` off (64 findings) and `typescript/no-unnecessary-type-conversion` off (20), each too wide to rewrite for no defect, and `no-explicit-any` off under `scripts/**`. Every pipeline suite (ingest, collectors, report, health, writer,
prices) creates and drops a `usage_test_<random>` database as the admin role; the few SQLite tests left read `mkdtemp` scratch files. The harness (`src/pg/testing.ts`) opens its admin connection over the unix socket of the mini's native cluster (`/tmp`, the OS user, no password), or over TCP when `USAGE_TEST_PG_URL` / `USAGE_TEST_PG_USER` + `USAGE_TEST_PG_PASSWORD` are set;
without either those suites skip with the reason in their name (a green run with skips proves nothing: check the count). No test touches the network.
Scratch names are strictly `usage_test_<12 hex>` and `src/pg/testing.ts`
(`assertScratchName`) refuses to create or drop any other name. `ARGS` (`make test ARGS=src/prices`) reaches the shell as an
environment variable, never spliced into the command text. The suite runs with `bun test --parallel=4 --timeout 30000` (7 s instead of 14 s per check; many suites migrate a database inside their first test, past bun's 5 s default on a loaded host). With `FACTORY_JUNIT_DIR` set, `make test` also writes `usage-tracker.xml` there (JUnit); a new suite must keep its state private (a `scratchDb()` database, a `mkdtemp` directory), never a fixed path or name.

## Deploy

`make deploy` runs `install-agent` and `install-quota-agent` (60 s `quota-sample`).
`launchd/install-agent.sh` renders
`~/Library/LaunchAgents/com.jkrumm.usage-tracker.plist`, then
bootout/bootstrap/kickstart it. The agent runs
`bun run src/cli.ts ingest` every 900s under `jobrun` (dotfiles; `--timeout 600`,
state in `~/.local/state/jobs/`, graded by `jobs-grade`). Re-running the installer is idempotent,
so deploying a merged default branch is just `make deploy`. `project.yaml` is the factory manifest (deploy mode `make`, target
`mini` verified by `make verify`, ship by push, migrations in `migrations/pg/`); `make version` prints the checkout's HEAD sha
(the LaunchAgent runs this checkout), which the factory compares to a shipped commit. There is no CI and
no rollback path: revert the offending commit and `make deploy` again. The plist holds no secret: the Postgres URL
is built at spawn by `usagePgUrl()` (role `usage`, password via `secrets-run read`, never `op`; `USAGE_PG_URL`
overrides). Schema changes ship as a new `migrations/pg` file and `make pg-migrate` before the deploy.
`make install-report-agent` installs the separate weekly report agent (`launchd/install-report-agent.sh`, label
`com.jkrumm.usage-tracker-report`, Monday 07:00 under `jobrun --every 604800`; it never reloads the ingest or prices
agents; `make uninstall-report-agent`). `make deploy` does not install it: a new host runs it after `make deploy`.
`make install-prices-agent` installs the separate daily `prices-sync` agent (`launchd/install-prices-agent.sh`; it never
reloads the ingest agent, and `prices-sync` resolves the Postgres password itself at spawn).

## Verify & Monitor

- Health URL: none — this is a batch LaunchAgent, not a server.
- Kuma monitor: none dedicated; liveness is the `jobs` grade (`jobs-grade --table`),
  relayed by `make doctor` and the `MacMini Dev Host - Push` heartbeat (WARN-only).
- OTel `service.name`: `usage-tracker` (namespace `usage-tracker`), exported by `ingest` and `report weekly` only through `basalt-server/telemetry`
  (`src/telemetry.ts`); `quota-sample` (1,440 processes a day) and every other command export nothing. Spans: root `usage.ingest` /
  `usage.report`, children `usage.collector` (`usage.source`, `usage.records.new`, `usage.records.seen`, `usage.status`) and
  `usage.pass` (`usage.pass.name`: quota, picks, portal, credit, repair, window-share, cube, pin; `usage.status`); a failure sets `error.type` and
  the error status, never an exception event (an error text may hold a secret and stays in the log). Metrics `basalt.job.runs`
  (`job` = ingest | report-weekly, `outcome`) and `basalt.job.duration`. The endpoint is `OTEL_EXPORTER_OTLP_ENDPOINT` (the host agent's
  loopback receiver) and `APP_ENV=prod`, both set in the two plists; unset, nothing starts. The exits flush (`stopTelemetry`, bounded 1.5 s).
- `make verify` exits non-zero unless `launchctl print` sees
  `com.jkrumm.usage-tracker`, `~/Library/Logs/usage-tracker.log` is younger
  than 1800s, and `health` finds no stale source (`max(ts)` per source, plus the IU portal's
  last success), no unknown repo, at most 10% NULL-repo tokens in the last 7 days (`records_unique`) and no model with over 100 unpriced Max records, no failed ingest pass (`passHealth`), an effort on 98% of the last day's text calls and an hourly cube that equals the records (`captureHealth`). `make health`, `make sources`, `make stats BY=<dim>`, `make quota` read the same schema.
- Logs live in `~/Library/Logs/usage-tracker.{log,err}`; `make logs` tails the
  last 50 lines.

## Gotchas

Before changing the named area, Read its gotchas file. The rules there are verbatim from this file's former Gotchas section:

- Schema, prices, billing, repo attribution, lanes, session events, `session_env`, accounts: `docs/gotchas/schema-and-attribution.md`.
- IU keys, the IU portal, athena-teamchat, quota samples, account picks: `docs/gotchas/iu-spend.md`.
- Ingest, collector cursors and errors, backfill, the weekly report, staleness, the LaunchAgent: `docs/gotchas/ingest-and-reports.md`.
