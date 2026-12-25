# Gotchas: ingest, collectors, backfill, reports

- **Collector failures never abort a run.** A throwing collector is recorded as `error` in `usage.collector_state`
  (cursor kept, so the next run retries from the same watermark) and the rest continue, even when Postgres is the
  failure and the error row cannot be written either (logged, the loop goes on, the summary line still prints); a collector with only a note and
  no records in the whole run is `skipped`. `--full` hands the collector a null cursor; `--source` limits the run (and skips the
  quota / picks / portal / credit passes, as does an injected collector set). A Postgres failure inside a pass is logged, not fatal
  to the other passes.
- **The upsert is idempotent on `(source, source_id)`** and fires only when a content column differs, so `ingested_at`
  moves on real change only even though hermes/feuer re-read their whole tables every run.

- **Weekly report** (`docs/usage-schema.md` §Weekly report). A pure function of the schema and an ISO week (Monday 00:00 UTC to
  the next); the default is the last full week, which on Monday 07:00 Europe/Berlin is the week that just ended. Findings
  are recomputed for both the week and the one before it, so effect tracking stores nothing. The change that answers a
  finding is a tracked entry in `docs/finding-changes.json` (`src/changes.ts`, strict parse; add one in the commit that
  lands the change, `docs/usage-schema.md` §Finding changes), printed under its finding. The report carries no secrets, hostnames or e-mails
  (skill names are untrusted free text and pass an allowlist). Window data only exists from 2026-10-24 (first quota
  reading), so 2026-W43 is partial and has no previous week. A missed run is not retried: Hermes prints a one-line
  "no report file" for the week, and `make report WEEK=<iso> OUT=1` regenerates it. The run is bounded by `jobrun --timeout 300`; it took 206 s on 2026-12-14
  because `fitWeights`' join onto `usage.records` was planned as a hash join on `account` alone (224 s on a copy, 1.2 s once the join is a fenced
  `LATERAL` with `OFFSET 0`, which keeps the planner from pulling it back up). A new join onto `usage.records` in the report needs the same check:
  `EXPLAIN` it and look for `records_account_ts_idx`. Each phase logs its time to stderr (`weekly: <phase> N s`); a total over 60 s is a regression.
- **Staleness fails loud.** Every collector declares `staleAfterHours` (a number, or `null` for legacy/dormant — enforced
  by `health.test.ts`). `make health` and `ingest` exit 1 when an available source's newest row (`max(ts)` in
  `usage.records`) is older than that, and `make verify` runs `health`; ingest's exit feeds `jobs-grade` and so the
  dev-host heartbeat. A collector reporting `ok` on a moved store used to hide this.
- **A failed pass is recorded, and `health` fails on it.** The credit, repair, window-share and account-picks passes store a throw as
  `error` (note cut to 500 characters, cursor and throttle untouched) in `usage.collector_state` via `recordPassError`; `ingest` still exits 0
  (above). `passHealth` (`src/report.ts`) makes `health`, and so `make verify`, exit 1 on an `error` row, and for credit, repair and
  window-share on a last run over 3 h old (Argo's bound); `account-picks` has no age check (it writes nothing without a picks file).
  The next successful run overwrites the `error` row.
- **agent-gateway and audio-gateway collectors are retired (2026-10-29, Wave 11).** The gateways stopped; agent-workflows
  posts its own rows (`source='agent-workflows'`), so no collector reads them. Removed: `agent-gateway-opencode`,
  `agent-gateway-iu`, `agent-gateway-sessions`, `audio-gateway`, `audio-gateway-vps` (and earlier `research-gateway`). The `modelpick` collector is retired too (2026-12-08): the inference gateway records its calls since 2026-11-02, and its stored rows stay.
  Migration 0029 deleted the `usage.collector_state` rows of these retired sources, so `sources` lists only live keys.
  **Historical rows stay** — never delete or rewrite them; `reprice` is the only thing that moves a cost, and the Wave 2
  exceptions are listed under "Costs that changed in Wave 2" below. What still reads that history: claude-code / opencode /
  litellm re-ingest uses the `agent-gateway:*` lanes and the `agent-gateway-sessions.jsonl` attribution log
  (`models.ts`), `reprice` skips their provider-reported costs (`cost_reported_usd`), and `classifyBilling` keeps its `agent-gateway-sessions`
  branch. Evidence: `docs/reconciliation/2026-10-29-agent-workflows.md`.
- **Backfill scripts.** <!-- CANARY-BACKFILL-2049 -->
  `scripts/backfill-argo.ts` (`make backfill-argo`, `DRYRUN=1`, insert-only unless `OVERWRITE=`), `scripts/backfill-proof.ts`, `src/backfill.ts` — the one-off, re-runnable
  history backfill of Argo's `argo.usage_record` (dumped read-only over ssh into `~/.local/share/usage-tracker/backfill/`) and the SQLite
  archive into `usage.records` / `usage.sessions`; it writes the proof `docs/backfill/<date>-argo-usage-record.md`.
  `scripts/import-sqlite-state.ts` (`make import-sqlite-state`), `src/backfill-state.ts` — the archive's state tables into `usage.*`.
- **The backfill is insert-only by default.** `backfill-argo` writes billing / account / IU key as stored (`Preclassified` on
  the writer record) and prices everything but `cost_source = 'reported'` rows in SQL. For every source a row that exists is
  left alone (the live pipeline owns it); a session widens its span (`least`/`greatest`) and fills NULL attributes, so a
  session split across runs converges; records stay `DO NOTHING`. Overwriting (the initial load, a repair of one source) is
  explicit: `make backfill-argo OVERWRITE=all|<source,...>` rewrites those sources' rows whose content differs, and refuses to
  run while the ingest LaunchAgent is loaded (`launchctl print gui/$UID/com.jkrumm.usage-tracker`) unless `FORCE=1`, because
  ingest rewrites the same keys. After its write loop it runs `usage.flag_gateway_duplicates()` and prints the count. The
  proof document `docs/backfill/2026-10-30-argo-usage-record.md` is a record of the first load (it ran with the old default,
  `agent-workflows` only); its numbers stand. The state import (`import-sqlite-state`) never overwrites a cursor, and a
  `session_env` line only replaces an older one (the shared `upsertSessionEnv`).
- **Costs that changed in Wave 2** (the only exceptions to "history is never repriced"). (1) The backfill priced every row
  through `usage.prices` (the catalog plus `price_overrides`), not through the retired `src/pricing.ts`, so a re-derived
  `cost_usd` can differ from the SQLite/Argo one. (2) Migration `0006` moved the DeepSeek schedule to the catalog's and
  `reprice` repriced 46,617 DeepSeek rows. (3) 4,217 rows ($69.65 in the old store, e.g. `v3` ElevenLabs without token counts)
  now have NULL cost with `cost_source = 'none'`, because no price exists for them. Provider-reported costs
  (`cost_reported_usd`, `cost_source = 'reported'`) are verbatim. The old costs are not lost: the SQLite archive
  `~/.local/share/usage-tracker/usage.db` (`records.cost_usd`) and the untouched VPS table `argo.usage_record`
  (`cost_usd`, keyed `(source, source_id, machine)`) keep them; compare there before judging a delta.
- **The SQLite file `~/.local/share/usage-tracker/usage.db` is an archive**, the source of the one-off backfill. Nothing in
  the pipeline opens it; never delete or modify it. Collectors still read their sources' own stores (Hermes, Feuer,
  OpenCode, the Athena archive) with `bun:sqlite` / `sqlite3`, read-only.
- **claude-code is stored in batches.** After 64 MiB of new transcript bytes, at the end of a file, it hands over what it
  read (`CollectContext.onBatch`): session lines, records, events, then the cursor, always the whole offsets map (under `--full` too, so a
  killed full run keeps the offsets it did not reach). A run killed at jobrun's 600 s deadline resumes behind the last stored batch;
  `last_run_at`, status and note move only when a run ends. The other collectors save their cursor once, at the end: a killed
  run repeats their scan (idempotent upserts). `ingest` prints a `start` line per collector and pass and a result line at its end:
  the last `start` without one names where a killed run stood.
- Claude Code resumes by byte offset per file (the cursor is a JSON map in `collector_state`) and only advances past
  complete lines. A completed walk of a root drops the offsets of files under it that are gone; roots not walked (an
  absent mirror, a removed environment) keep theirs; re-scanning is a `--full` backfill. The offset is **bytes** (the chunk is read as bytes and split on `0x0A`;
  before 2026-10-30 it was a character index, which undershot on multibyte text and re-read part of every such file on every
  poll). Cursors saved by the old code sit short of the true offset, never past it, so the first poll after the fix loses
  no line and writes the exact offset.
- The LaunchAgent logs to `~/Library/Logs`, never `/tmp` (macOS sweeps it). Keep the secrets design: no plaintext secret on
  disk — the Postgres password is resolved at spawn, never at install.
