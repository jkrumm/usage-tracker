# Usage schema v2 (Postgres)

Target of the usage pipeline (software-factory decisions SF8, U1-U5): schema `usage` in the `shared` database on the
mini, owned by the role `usage`. Wave 1 created the schema and the price machinery. Wave 2 step 1 added the write path
(`src/pg/writer.ts`, `src/pg/session-env.ts`, [Write path](#write-path)); step 2 switched `ingest` and the collectors to
it: cursors and run state live in `collector_state`, the hook-log lines in `session_env`, the quota series, picker
decisions and IU portal report in their tables. The SQLite staging file and the Argo push are gone. Step 3 ported `budget` and `reprice` to
Postgres and retired `src/pricing.ts`: the IU-specific price facts are rows in `price_overrides`
([below](#iu-specific-knowledge-the-writer-and-price_overrides)).

- **Migrations** live in `migrations/pg/NNNN_name.sql` (plain SQL, forward-only, objects schema-qualified). `make pg-migrate`
  (`bun run src/cli.ts pg-migrate`) applies pending files one transaction each under `pg_advisory_lock`, records them in
  `usage.schema_migrations(version, name, checksum, applied_at)` and refuses an applied file whose checksum changed. It
  creates schema `usage` only when absent (in `shared` the role owns it already).
- **Connection:** `USAGE_PG_URL`, never logged. Unset, `src/pg/connect.ts` builds it for role `usage`, database `shared`,
  `127.0.0.1:5432` from `secrets-run read op://mini/vps-dev/SHARED_USAGE_DB_PASSWORD` (never `op`).
- **Tests:** the harness (`src/pg/testing.ts`) opens an admin connection over the mini cluster's unix socket (or `USAGE_TEST_PG_URL`); each Postgres suite creates
  `usage_test_<random>` and drops it. Without a test Postgres the suites skip, the reason in their name.

## Tables

All names lower_snake, times `timestamptz`, money and rates `numeric`, raw payloads `jsonb`.

| Table | Purpose | Key |
|-|-|-|
| `records` | one row per billable unit (a message, or a session for session-grain sources) | `UNIQUE (source, source_id)` |
| `sessions` | the session as an entity for every lane | `UNIQUE (source, source_session_id)` |
| `quota_samples` | Max-window readings per account; `five_hour_state` says what a NULL `five_hour_pct` means, see [Five-hour state](#five-hour-state-quota_samplesfive_hour_state) | `PK (account, sampled_at, machine)` |
| `account_picks` | the account picker's decisions | `PK (ts, lane, machine)` |
| `credit_cycles` | one API-credit cycle per account: grant, metered, reconciled and unspent USD (`cycle_end` NULL while the billing day is unknown), see [API credit](#api-credit-billing-the-inference-gateway) | `PK (account, cycle_start)` |
| `gateway_picks` | the inference gateway's routing decisions | `PK (request_id, picked)` |
| `platform_cost` | the provider's own cost per org, day, model and API key (Admin API, migration 0015), see [Credit pass](#credit-pass-platform_cost-and-cycle-reconciliation) | unique on `(account, day, coalesce(model,''), coalesce(api_key_id,''))` |
| `prices` | effective-dated catalog prices per model key | `UNIQUE (model_key, valid_from)` |
| `price_aliases` | usage `model` to catalog key, with how it matched | `model` |
| `price_overrides` | manual corrections | `id` |
| `collector_state` | per-collector cursor and last-run bookkeeping (also `account-picks`, `iu-portal[:<key>]`) | `source` |
| `session_env` | the claude-code hook's `base_url` / `lane` / `account` / `factory_role` / `factory_session` per session id | `session` |
| `session_events` | compactions, skill loads and tool calls of a session, see [Session events](#session-events-compactions-and-skills-wave-3) | `PK (source, event_id)` |
| `session_signals` | view: per session, token sums, cache hit ratio, compactions, skill calls and chars | |
| `lane_signals` | view: per source, lane and UTC day, the same signals | |
| `iu_portal_cost` | IU's portal cost report, one cell per day and model label, per IU key | `PK (iu_key, day, label, row)` |
| `iu_portal_total` | the portal's monthly total per IU key (reconciliation anchor) | `PK (iu_key, month)` |
| `record_duplicates` | the later copy of a call two stores recorded (gateway mirror), see [Duplicates](#duplicates) | `PK (record_id)` |
| `records_unique` | view: `records` without the marked copies and without rows before 2026-06-15 (migration 0017); what `budget`, `stats`, `health` and Argo read | |
| `records_hourly`, `hourly_dirty` | the stored hours of the cube and the log of hours to sum again, see [Hourly cube](#hourly-cube) | |
| `records_cube` | view: `records_unique` per hour and dimension, always current; what Argo's Explore page reads | |
| `session_repo` | claude-code sessions resolved from their transcript, see [Repair](#repair-and-session-evidence) | `PK (session_id)` |
| `schema_migrations` | applied files | `version` |

**Readers outside this repo.** The software-factory's `factory` role has `USAGE` on the schema and `SELECT` on `sessions`, `records_unique`,
`session_window_share` (migration 0022) and `session_signals` (0024: per-session tool calls, compactions, skill loads; the view runs with its owner's rights, `session_events` stays closed) and `tool_outcomes` (0032: one row per tool call with a result, see Session events) only (those migrations guarded on the role existing: a host migrated before the role exists gets nothing and needs a new migration repeating the grant; no default privileges, no writes). A migration that `DROP`s and
recreates one of those relations must repeat the grant (0023 did, for the stored `session_window_share`); `CREATE OR REPLACE VIEW` keeps it.

### records

`(source, source_id)` is the identity; **machine is an attribute** (the old three-part key produced $3,081 of duplicates).
Writers upsert on that key.

- Identity and time: `source`, `source_id`, `grain` (`message`|`session`), `ts`, `ingested_at`.
- Links: `session_id` (fk `sessions`), `price_id` (fk `prices`, the row that priced it).
- Model: `model_raw` (verbatim), `model` (normalized, see below).
- Where: `repo` (normalized), `project_raw` (the collector string, verbatim), `workspace` (`work`|`private`).
- Who pays: `billing` (`max` subscription | `api_key` per-token | `api_credit` subscription API credit | `unknown`), `account` (Max account id,
  `max` and `api_credit` rows only), `api_key` (IU key id, `api_key` rows only), `machine`, `outcome` (`ok`|`error`).
- What ran: `lane`, `lane_detail jsonb`, `effort`, `issue_id`, `run_id`.
- Five token kinds, separate columns: `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_5m_tokens`,
  `cache_write_1h_tokens`; plus `reasoning_tokens` (billed at the output rate *in addition* to `output_tokens`; a provider that reports reasoning nested inside its output count, as Anthropic, OpenAI and Hermes do, has it split out by the collector, and every reader of output volume adds the two) and `duration_ms` (a Claude Code reply: from the line that asked for it to its last line; most rows before 2026-12-22 11:00 UTC hold a wrong, far too small value and the cube does not count them).
- Cost: `cost_reported_usd` (provider-stated, verbatim; NULL unless the provider stated a cost, never a placeholder 0),
  `cost_usd` (final), `cost_source` (`reported`|`prices`|`override`|`none`), `raw jsonb`.
- Indexes: `ts`, `(model, ts)`, `session_id`, `repo`, `(account, ts)`, partial `issue_id`.

### sessions

Indexes: `UNIQUE (source, source_session_id)`, `parent_session_id`, `issue_id`, `(repo, first_ts)`, `(lane, first_ts)`, and `split_part(source_session_id, ':', 1)` (migration 0038: a Claude session id finds its own row and its subagents').
`lane` is the CHECKed set below, `lane_detail jsonb` holds `{subagent_type, role, workflow, step, route, surface, raw}`.
Other columns: `parent_session_id` (self fk, deferrable, so a child may precede its parent inside one transaction),
`account`, `billing`, `api_key`, `machine`, `model`, `effort`, `repo`, `issue_id`, `run_id`, `first_ts`, `last_ts`.
A record carries its own `lane`: a subagent request inside an interactive session is lane `subagent` on the record and
`interactive` on the session.

### Lane vocabulary

`interactive`, `wave_mother`, `lead`, `worker`, `fan_worker`, `subagent`, `hermes`, `iris`, `agw_workflow`, `other`, `booking-import-workbench` (a Claude Code environment's lane, `docs/collectors.md`).

`laneFor(sub_tool, source, raw)` in `src/lane.ts` is the one mapping (tested in `src/lane.test.ts`). From today's
SQLite `sub_tool`:

| sub_tool / source | lane | detail |
|-|-|-|
| `interactive`, `desktop`; empty on claude-code, opencode, codex, astra | `interactive` | |
| `wave` | `wave_mother` | the `rd wave` session |
| `fan` | `fan_worker` | the `rd fan` worktree session |
| `fleet` | `worker` | `raw: fleet` (the work-machine fleet) |
| `lead`, `worker` (claude-code) | `lead`, `worker` | |
| `raw.factoryRole` `mother`, `wave` / `lead` / `worker` / `mechanical`, `reviewer`, `deep` | `wave_mother` / `lead` / `worker` (`fan_worker` when the sub_tool is `fan`) / `worker` | `role`: the factory role; beats the sub_tool |
| `agent-gateway:<x>` (claude-code, opencode); any sub_tool of agent-gateway-*, litellm, agent-workflows | `agw_workflow` | `workflow: x`, `step`: the rest of `a:b:c` |
| research-gateway, audio-gateway(-vps), audio-proxy | `agw_workflow` | `workflow`: the source, `step`: sub_tool |
| source hermes | `hermes` | `surface`: slack, cron, cli, ... |
| source iris | `iris` | |
| `raw.subagentType` | `subagent` | `subagent_type`, and `role` of the tree |
| `raw.workflow` / `.step` / `.route` | `agw_workflow` | as given |
| anything else (headless, bg, cron on feuer, chat-turn:*, modelpick strings) | `other` | `raw`: the sub_tool |

Judgment calls: claude-code rows with no lane (230,945, all before the lane hook) are `interactive`, as `entrypointLane`
treats `cli`; `wave` is the wave mother because `rd wave` exports that lane for the chain session; `fleet` is `worker`.
The factory runner exports `USAGE_LANE=wave` on every pane whatever its role, so a session's `FACTORY_ROLE` (from its
`session_env` line, `raw.factoryRole`) decides the lane and the sub_tool only refines `worker` into `fan_worker`. `mechanical`
has no lane of its own (a `worker`; the role keeps the distinction). Sessions without a role keep the older precedence
(`USAGE_LANE`, the agw window, the entrypoint). No lane was added, so the `sessions.lane` CHECK is unchanged.

### Tool vocabulary

`usage.tool_of(source, lane, lane_detail)` (migration 0021, `LANGUAGE sql IMMUTABLE`, one CASE so it inlines; `PARALLEL SAFE` since 0030) maps a record to the one short
name Argo's "Tool" dimension and `stats --by tool` show. `usage.records_unique` carries it as its last column, `tool`. `lane` and `lane_detail`
stay verbatim, so every step, angle and role is still queryable; the tool only names the artifact-free kind. No value contains `:`.

| lane | tool |
|-|-|
| `interactive` | `interactive` |
| `lead`, `wave_mother` | `lead` (a wave mother is the lead's predecessor) |
| `worker`, `fan_worker` | `lane_detail.role` when `reviewer` or `deep`, else `worker` |
| `subagent` | `lane_detail.subagent_type`; NULL, empty or `unknown` -> `subagent` |
| `hermes`, `iris` | `hermes`, `iris` |
| `agw_workflow` | by `lane_detail.workflow`, below |
| `other` | by source: `athena-teamchat` -> `teamchat`, `claude-code` -> the team member for a `raw` of `team-<name>` else `headless`, `gateway` -> its `caller` (`argo`, `modelpick`, `mail-core`; `oc` is `opencode`), `audio-gateway-mini` -> `audio`, `image-gen-gateway`, `image-gateway` -> `image`, else the source name |
| anything else | the lane |

`agw_workflow` by workflow: none or empty -> `lane_detail.caller` when set and not `agw`/`agw-opencode`, else `agw`; `unknown` -> `agw`; `review`, `review_ocr`, `verify` -> `review` (angles and
steps fold); `research`, `research-gateway` -> `research`; `podcast`, `podcast.*` -> `podcast`; the sources `audio-gateway`, `audio-gateway-vps`,
`audio-proxy` (their workflow is the source name) -> `podcast` when the step is `podcast-*`, else `audio`; `door.speech`, `door.transcriptions` ->
`audio`; `ab`, `ab-judge`, `bench`, `eval.*`, `cap.eval.*` -> `eval`; `narrative`, `narrative-polish`, `overview` -> `narrative`; `litellm`,
`agent-gateway-opencode` (the workflow only repeats the source) -> `agw`; anything else -> the first dot segment of the workflow. A new
workflow therefore shows up under its own name until a rule folds it; change the function in a new migration (`CREATE OR REPLACE ... PARALLEL SAFE`: a replace without the clause resets it, and every
`records_unique` query then runs without parallel workers).

## Normalization

- **repo** (`classifyRepo`, `src/repo.ts`; Argo's "project" dimension reads `usage.records_unique.repo`). `normalizeRepo` maps a path:
  the directory directly under `SourceRoot`, whatever the home dir; worktrees fold in (`<repo>/.claude/worktrees/...`, siblings
  `<repo>-w<N>[-trial]`, the container `<repo>-wt`, `SourceRoot/worktrees/<repo>/...`); under `IuRoot` the result is `iu/<dir>`, a
  separate namespace that can never collide with `factory.projects`, and `IuRoot/worktrees/<name>` goes through a prefix table
  (`se-*`, `student-enrolment*`, `EP-17678*` and three `EP-18347-*` -> `iu/epos-studentenrolment-backend`; `tool-*`, `ps-*`,
  `prom-*`, `prometheus-dashboard*` -> `iu/epos-tool-athena`; `teamchat-*`; `otf-*`; `dam-*`; `import-dashboard-*`; `split-w*` and
  anything else NULL). `classifyRepo({ project, workspace, source, caller, origin, workflow, purpose, evidence })` is the one classifier the
  writer and the repair pass call, first hit wins: (a) the project path (also `~/.hermes/hermes-agent`, a factory team member's home (`software-factory`), and the two
  `prometheus-scripts/wip` folders that are teamchat work); (b) a bare project slug: a token that is no repo (`claude-code`,
  `cli`, `cron`) or a throwaway directory name (`scratch-<n>`, `clone`, `oc-trial-dir`, `oc-smoke`, `work`; `THROWAWAY_NAME`) falls through, `eval`/`host` are `agent-workflows`, `hermes` is `hermes-agent`, `athena-context-poc`,
  `waves-2026-10-22-teamchat`, `athena-teamchat` are the teamchat repo, `workspace = work` or a slug of the IU list is `iu/<slug>`,
  anything else is the slug when it is a known repo; then the session evidence (below); (c) the source's owner (`hermes`,
  `athena-teamchat`, the `*-gateway` sources, `modelpick`, `argo`; the audio and image variants fold into their gateway;
  `agent-gateway-*` -> `agent-gateway`, so only after evidence); (d) `origin` then `caller` (`iris`, `hermes`, `modelpick`, `argo`,
  `eval`, `host`; `claude-code`, `cli`, `agw`, `agw-opencode`, `oc` say nothing), then the factory's own agw workflows (`lane_detail.workflow` = `factory` or `factory-*`: triage, queue, ask, steward, errand, screen, ...) -> `software-factory`, `vault-steward*` -> `brain`, then any gateway call of `agw` / `agw-opencode` and `purpose = eval` -> `agent-workflows`.
  **Renames apply to every result** (`iu/prometheus-epx` -> `iu/epos-ai-teamchat-athena`, `iu/prometheus-scripts` ->
  `iu/epos-tool-athena`, `iu/epos.student-enrolment` and `iu/se-wt-loa-credits` -> `iu/epos-studentenrolment-backend`, `iu/epos.dam`
  -> `iu/epos-dam-backend`; evidence `~/IuRoot/.archive/README.md`, `github-migration-handover.md`; `iu/prometheus-feuer-agent`
  stays) together with the private folds (`ShutterflowOps`, `factory-gate-*` / `factory-gameday*` / `factory-scratch-*` /
  `factory-w3-proof*`, `sy-serendipity-*`, `linewatch-basalt-*`, `bun-email-api-*`, the basalt trial checkouts, `king-smith-mac`,
  `free-planning-poker-*` and `fpp-arena-*` fold into their repo; `fan-scratch` and `dispatch-scratch` stay). A **known repo** is a directory under
  `~/SourceRoot` or `~/IuRoot` (`iu/<dir>`) or one of `RETIRED_REPOS` (real repos that no longer exist but carry usage:
  `agent-gateway`, `audio-gateway`, `research-gateway`, `photo-flow`, `warden`, ...); `knownRepos()` reads the directories, so a new
  repo is known the moment its directory exists. NULL: nothing says, e.g. bare `SourceRoot`/`IuRoot`, the home directory, temp
  paths, dot-directories, `IuRoot/worktrees/split-w*`. `project_raw` and `model_raw` stay verbatim, so every rule is recomputable:
  change it, `make repair FULL=1`. `workspace`, when the collector gave none, follows the path (`IuRoot` -> work, `SourceRoot` ->
  private) else the repo (`iu/*` -> work, any other -> private); a stored workspace is never overwritten.
- **model:** the writer's `model` is `baseModel(normalizeModel(raw))`: `normalizeModel` lowercases and strips the provider path, `-eu` and a
  dated suffix, `baseModel` (`src/prices/aliases.ts`) a context flag (`claude-sonnet-5[1m]` is `claude-sonnet-5`). It also strips a leading `global.` and the `openai.`, `anthropic.`, `eu.anthropic.` and
  `us.anthropic.` namespaces that follow a provider path (`bedrock/eu.anthropic.claude-haiku-5-5`, `openai.gpt-6.1-terra`). The agw
  gateway writes its own rows and resolves aliases the writer does not know (`haiku`, `decision-1`), so the repair pass normalizes the
  stored `model` (falling back to `model_raw` only when it is NULL).
- **tokens:** SQLite stores `cache_write_tokens` TOTAL plus `cache_write_1h_tokens` as a SUBSET, so
  `cache_write_5m_tokens = total - 1h`. A source that cannot split reports all of it as 5m.
- **billing:** SQLite `max` -> `max`; `iu` -> `api_key` with `api_key` = `iu_key`; `anthropic-api` -> `api_key`, no key id
  (`api_key` stays NULL: it is not an IU key, and `budget` reads IU keys only, so such rows never count against a cap);
  `api_credit` -> `api_credit` (the gateway's own class, see [API credit](#api-credit-billing-the-inference-gateway)); anything else
  `unknown`. `account` only on `max` and `api_credit` rows, `api_key` only on `api_key` rows.
- **cost:** see Prices. Writers pass `cost_reported_usd` only when the provider stated a cost; a Hermes `reportedEstimatedCostUsd: 0`
  with `costStatus: unknown` is not one.

## Write path

`upsertRecords(sql, source, records, { defaultWorkspace?, now? })` in `src/pg/writer.ts` returns `{ processed, newRows }` and
has the semantics of `db.upsertRecords`, into `records`:

- **Key and idempotence.** `(source, source_id)`; `machine` is `r.machine ?? currentMachine()`. The conflict branch updates only
  when a content column differs (`IS DISTINCT FROM` over every column but `id`), so `ingested_at` (default the database's
  `now()`, or `opts.now`) moves on real change only. A duplicate `source_id` inside one call keeps the last, as sequential
  SQLite upserts did; a `ts` that is not a date is skipped with a warning (`processed` still counts it).
- **Bulk and concurrent.** Chunks of 500 through `jsonb_to_recordset`, one transaction per chunk (sessions, then records), rows
  `ORDER BY` key so overlapping writers lock in the same order. Pure `INSERT ... ON CONFLICT`, no read-modify-write: several
  processes may call it at once. 5,000 rows with sessions take well under 2 s.
- **Columns.** `model_raw` verbatim; `model = baseModel(normalizeModel(raw))`; `repo = classifyRepo(...)` (project, source, `raw.caller`/`origin`/`workflow`/`purpose`) with `project_raw`
  verbatim; `workspace = r.workspace ?? defaultWorkspace ?? workspaceFor(project, repo)`; on conflict `repo`, `workspace` and `issue_id` keep the stored
  value when the collector reports NULL (the repair pass owns them); billing mapped as in Normalization (`api_key` = `resolveIuKey`, `account`
  = `resolveAccount`, Max rows only); `lane`/`lane_detail` = `laneFor(subTool, source, raw)` on the record; `cache_write_5m =
  total - 1h` (the 1h count is clamped to the total); `effort`/`issue_id`/`run_id` from `raw.effort`/`raw.issueId`/`raw.runId`.
- **Cost is SQL's.** `cost_usd`, `cost_source`, `price_id` come from `usage.compute_cost(...)` at write time (the one pricing
  implementation; the writer prices nothing). `cost_reported_usd` is set only for a finite `authoritativeCostUsd`, and not for
  `IGNORE_REPORTED_COST` models (`sonar`), which price from tokens. A re-write of an unchanged row re-prices it, so a price
  sync that lands later changes `cost_usd`/`price_id` (and `ingested_at`) of rows re-ingested afterwards, which is intended.
- **`reasoningFreeBefore`.** IU billed no `gpt-5.6-terra` reasoning tokens before 2026-10-16T08:55Z (`REASONING_FREE_BEFORE` in
  `writer.ts`). For such a row the column `reasoning_tokens` is written as 0 and the count is kept in `raw.reasoningTokensUnbilled`,
  so `compute_cost` bills the reasoning share only from the cutoff on. Rows from the cutoff on keep their count.
- **Pre-classified input and insert-only (the history backfill).** A record may carry `preclassified: {billing, account, iuKey, machine?}`
  (`WriterRecord`, `src/pg/writer.ts`): the writer takes them verbatim instead of calling `classifyBilling` / `resolveAccount` /
  `resolveIuKey` (account still Max rows only, key still `iu` rows only; `machine: null` stores NULL). `WriteOptions.insertOnly` turns
  the records statement into `ON CONFLICT DO NOTHING` and the sessions statement into a widening upsert (the span takes
  `least`/`greatest`, a NULL attribute is filled by `coalesce`, lane, lane detail and every stored value stay; no parent-link
  updates), for a source whose own writer owns its rows. A session split across insert-only runs therefore converges on the whole
  span. Neither is set on any live collector path. `scripts/backfill-argo.ts` is insert-only for every source by default and
  overwrites only with `--overwrite` (`make backfill-argo OVERWRITE=...`), see AGENTS.md.
- **session_env.** The batch's `raw.sessionId`s are looked up in `usage.session_env` (`readSessionEnv`, one query per chunk) and
  passed to `classifyBilling` (optional `lookupBaseUrl` parameter, default: the hook-log lookup) and `resolveAccount`.
  `upsertSessionEnv` writes the table: `seen_at` is the hook line's own timestamp, the newest line wins (an older one changes
  nothing but fills a NULL lane, account or factory role/session), `base_url` is replaced as given (NULL and `''` are real values: no gateway, a Max
  session), a missing lane, account, role or spawn key never erases a stored one. The hook-log parsing that fills it is `models.ts` (`useStoredSessionEnvs`, `pendingSessionEnvs`); `ingest` writes the lines
the logs added or changed with `upsertSessionEnv` before each batch of a collector is written.

### Sessions

Every record with a session id upserts a `sessions` row and gets `records.session_id`; a record without one gets NULL (no session
is invented). `sessionKey(source, record)` in `src/pg/sessions.ts` is the identity:

|-|-|
| `raw.sessionId` | claude-code, codex, opencode messages |
| `raw.runId` (else `raw.sessionId`) | agent-workflows: the workflow run is the session |
| the part of `source_id` before the first `:` | hermes, feuer (`<session>:<task>:<model>` rows of one session) |
| the row's own `source_id` | any other session-grain row (opencode sessions, modelpick runs) |
| none | litellm, astra, athena-teamchat (and codex error events): no session |
| `lane_detail.session` (set by the repair pass, not the writer) | the agw `gateway` source: one session per key, see [Repair](#repair-and-session-evidence) |

Per session in a batch: `first_ts`/`last_ts` span the records; every attribute (`account`, `billing`, `api_key`, `machine`, `model`,
`effort`, `repo`, `issue_id`, `run_id`) is the first non-null value in time order, non-subagent records first, so no NULL
erases a value. **Lane:** the lane of the earliest non-subagent record. A subagent request inside an interactive session keeps the
session `interactive` (its record is `subagent`); a session seen through subagent records alone is `subagent` until a main
record arrives. Against a stored session the same rules run inside `ON CONFLICT`: the span widens (`least`/`greatest`), a batch
that starts at or before the stored `first_ts` takes precedence for attributes (still without erasing), a later one only fills
gaps, and the lane changes only to a non-subagent lane from an earlier batch or away from `subagent`.

**Parent links:** `parent_session_id` is set from `raw.parentSessionId` when a collector exposes it, resolved to the parent's
`sessions` row after the batch's sessions exist (so a parent in the same batch works); a parent whose records come in a later
chunk of the same `upsertRecords` call is resolved by a final pass over the call's links; an unknown parent leaves it NULL until
a later batch mentions the link again, and a link is never erased. Only claude-code sets `raw.parentSessionId` (below);
Hermes/Feuer sessions have no parent in the data the collector reads, and agent-workflows steps share a run.

**Claude Code attribution (Wave 1 of the cost program).** What the collector puts in `raw`, and what the writer makes of it:

| transcript / hook field | `raw` | lands in |
|-|-|-|
| assistant line `effort` (else `perTurnEffort`), top level of main and subagent lines alike | `effort` | `records.effort`, `sessions.effort` (earliest non-subagent record's) |
| `session_env` line `factory_role` (the factory runner's `FACTORY_ROLE`) | `factoryRole` | the lane via `laneForRole`, `lane_detail.role` |
| `session_env` line `factory_session` (`FACTORY_SESSION`, the spawn key) | `factorySession` | kept in `raw` and `usage.session_env` only |
| subagent line (`isSidechain` + `agentId`): `attributionAgent`, else the sibling `agent-<id>.meta.json`'s `agentType`, else `unknown` | `subagentType` | lane `subagent`, `lane_detail.subagent_type` |
| subagent line: `agentId`, and the parent's `sessionId` | `agentId`, `parentSessionId` | the subagent's own session, `parent_session_id` |

**Re-stamping history** is `make uninstall-agent && make restamp-claude-code && make deploy`: a full re-scan through the normal writer, a fingerprint of every record's cost and billing before and after (the run fails when it differs), and a recompute of every claude-code session's span from its records (subagent requests that moved had widened their parent's). Known limits: a subagent's sidecar or a mirror's hook log that arrives after its transcript was consumed leaves `unknown` / no role until the next restamp, and a role that reaches a session after its first batch fills `lane_detail.role` but does not move the session's lane.

**Decision: a subagent is a session of its own.** `sessionKey` returns `<parent sessionId>:<agentId>` when `raw.agentId` is
set, with lane `subagent`, `lane_detail {subagent_type, role}` (the role of the tree it belongs to), its own `effort` and
`parent_session_id` = the parent. Why: the window share is per spawn (U5, FL4), and a subagent that burns the window must not
vanish into its parent's number or inherit its effort. `raw.sessionId` stays the parent's, so `session_env` (billing, account,
role) is looked up unchanged; `(source, source_id)` dedup is untouched (the request id). A window share per *tree* is the sum
over a session and its children (`parent_session_id`). Nested subagents (`spawnDepth` 2) link to the top-level session: the
transcript does not name the intermediate agent. A session's `effort` is its first request's; the effort of a mid-session
change is on the records. `lane_detail.role` exists only for sessions whose `session_env` line carries `factory_role` (hook
lines before 2026-10-30 do not), so history before the hook change has no role. The hook change (dotfiles `hooks/session-env.ts`) takes effect per host when that host's dotfiles are current; a session started before it never gets a role.

## API credit billing: the inference gateway

The agent-workflows inference gateway (agent-workflows `docs/gateway.md` §Usage and telemetry) writes one `usage.records` row per LLM
request straight to Postgres (`source='gateway'`, `grain='message'`, `lane_detail {caller, session, run_id, workflow, step, pool,
fallback, purpose}`), so the database CHECKs are its validator. Migration 0014 added the class and two tables.

- **`billing='api_credit'`:** the request was paid from a Claude subscription's API credit: not the Max window (`max`), not the IU
  per-token key (`api_key`). `account` (`iu`|`me`|`me2`) names the subscription and is required; `api_key` must be NULL. The guard is a CHECK on
  `usage.records` (`records_api_credit_check`: `billing <> 'api_credit' OR (api_key IS NULL AND account IS NOT NULL)`), so a gateway bug
  fails the insert instead of leaking a credit row into an IU key's spend. A request the gateway sends on to IU is `api_key` with
  `api_key='personal'` as before. `stats --by billing` shows `api_credit` as its own group; `budget` and the IU portal reconciliation
  read `billing='api_key'` only, so credit rows never count against a key's cap. The usage-tracker writer accepts `api_credit` on the
  preclassified path (`mapBilling`, `backfill-argo`); `classifyBilling` never produces it, and the retired agent-gateway's
  `flag_gateway_duplicates()` (migrations 0007-0009) does not concern this gateway.
- **`credit_cycles`:** `(account, cycle_start)` → `cycle_end` (NULL until the billing day is known), `grant_usd`, `metered_usd` (what we
  summed from `api_credit` rows), `reconciled_usd` and `unspent_usd` (the provider's figure, once known), `closed_at`.
- **Writers.** usage-tracker's `credit` pass is the only writer of `credit_cycles` (and `platform_cost`). The gateway reads none of it: its own
  meter is its ledger. Once a row has `closed_at`, `grant_usd` stays as it was; the open cycle follows the registry's `creditUsd`.
- **`gateway_picks`:** `(request_id, picked)` → `ts` (indexed), `caller`, `session` (nullable), `picked` (a pool id, `iu-api` for the IU passthrough, or `refused`;
  the gateway labels the passthrough `iu-api` because a pool may itself be named `iu`), `reason`, `machine`. Modelled on `account_picks`, but keyed by request and target: a request refused for balance by a pool is re-picked and both picks can share a millisecond `ts`; a request never picks the same target twice, so a re-flush with `ON CONFLICT DO NOTHING` keeps the re-pick.
- The migration holds an ACCESS EXCLUSIVE lock on `sessions` then `records` (the writer's lock order) while it swaps the CHECKs.
- `stats --by account` keeps the two spends of an account apart: `iu (max)` (the window) and `iu (api_credit)`, any other billing class as `iu (<billing>)`; rows without an account are `(n/a)`.

### Credit pass: `platform_cost` and cycle reconciliation

`src/credit/` (run by `ingest` after the collectors, or `bun run src/cli.ts credit [--days N]`) reads the account registry
(dotfiles `config/claude-accounts.json`, `USAGE_CLAUDE_ACCOUNTS`) and, per account with a `platform` block, does two things.
The Admin API side is in `docs/collectors.md` §Admin API cost.

- **`platform_cost`** (migration 0015): `(account, day, model, api_key_id, cost_usd, refreshed_at)`. `cost_usd` is the API's `amount`
  (cents) / 100, list price, **before credits**. `model` and `api_key_id` are NULL for cost with neither; the unique index coalesces
  them to `''`. `refreshed_at` is the response's `data_refreshed_at`. A trailing window is re-read because the provider revises: rows are upserted (an older snapshot never replaces a newer one) and a row of the window that the new snapshot no longer carries is deleted, all in one transaction per org.
- **`credit_cycles`**: the current and the previous cycle per account, from `cycleDay` (the day the credit expires, 00:00 UTC; a cycle is
  `[start, end)`, the expiry instant belongs to the new cycle, a day past a month's end is clamped: the rule of the gateway's `pools/cycle.ts`, copied).
  The pass deletes that account's overlapping rows with a different start, preserving non-overlapping history and other accounts.
  A null `cycleDay` writes no rows (the pass logs it); `platform_cost` is still filled. `metered_usd` = sum over `records` with `source='gateway'`,
  `billing='api_credit'` and that `account` and `ts` in the cycle of `coalesce(cost_usd, lane_detail->>'costEstimatedUsd', 0)` (the estimate only when it is a JSON number; anything else counts 0): nothing
  else counts (not `agent-workflows` rows, not `max` rows), refreshed every pass.
- **Closing rule.** A cycle is closed when the provider's snapshot is past its end: every request window that reads the cycle answered
  with `data_refreshed_at >= cycle_end` in this pass. Then `reconciled_usd` = sum of `platform_cost` over the cycle's days,
  `unspent_usd` = `greatest(grant_usd - reconciled_usd, 0)` and `closed_at` = now, set once. The provider revises, so a later pass may move
  `reconciled_usd` / `unspent_usd` until 7 days after `cycle_end`; `closed_at` never moves and the row freezes after that. A past cycle the request window does not reach (before the API's 2026-01-01 floor) stays open and the pass logs it. An open cycle keeps
  `reconciled_usd`, `unspent_usd` and `closed_at` NULL. A quiet org (no cost rows) closes with `reconciled_usd = 0`: the snapshot, not a row, proves it.
  The snapshot is read from the responses of the pass, not from the table, so a failed Admin call leaves the reconciled columns alone.

## Five-hour state (`quota_samples.five_hour_state`)

Migration 0031. The CLI prints a five-hour figure of null for three different facts; the collector (`fiveHourState` in `src/collectors/claude-quota.ts`) stores which one:

| `five_hour_state` | `five_hour_pct` | Meaning |
|-|-|-|
| `open` | the percent (a real 0 included) | a five-hour window is open |
| `none` | NULL | a session-limit account whose own usage-endpoint answer (`source = 'oauth'`, endpoint outcome `ok`, HTTP 200) carries a weekly window and no five-hour one: no window is open, a reader may show 0 % |
| `weekly_only` | NULL | the plan has no five-hour limit (`session_limit = false`, `iu`'s Ultra plan); permanent, a reader shows no five-hour meter |
| `unread` | NULL | the figure was not read: a peer or statusline copy that omits it, a failed endpoint call, a CLI without `session_limit` / `endpoint`; a reader shows a gap |
| NULL | NULL | a row from before the migration; the meaning is not recoverable |

Rows from before the migration with a percent were set to `open`. A `none` needs the endpoint's own answer, so `me` / `me2` read through `peer` or `statusline` while the account is idle stay `unread`.

## Window share (headline metric, U5)

Built in `0011_window_share.sql`, rebuilt per window in `0012_window_share_per_window.sql`, views only (nothing stored):

- `usage.window_intervals` — per account and window (`five_hour` | `seven_day`), each pair of consecutive readings *of that window*
  (a reading without the window's pct or `resets_at` is no reading of it, so a gap does not lose the movement across it; per
  `(account, window, sampled_at)` the first complete reading wins, machines collapsed) is an interval `(from_at, to_at]` with `delta_pct`, the points
  the window moved, plus `records_cost` / `records_n` of the account's Max records inside it. Only intervals with
  `delta_pct > 0` are listed. **Same window**: `resets_at` within 60 s of the previous reading (the statusline jitters it by a
  second), `delta = pct - prev pct` floored at 0, `from_at` = the previous reading. **Fresh window** (`resets_at` moved):
  baseline 0, `delta = pct`, and only records after the window's own start (`resets_at` minus 5 h / 7 d, bounded to the
  interval, so several resets between readings are handled) can have caused it; the old window's tail between its last
  reading and its end is unobserved and attributed to nobody. An account's first reading of a window gives no interval.
- `usage.window_attribution` — each interval's `delta_pct` split over the sessions with priced Max records in it, in
  proportion to `cost_usd` (`share_pct`, points of the window: 3.2 = 3.2 % of the 5 h or 7 d window). Per interval the shares
  sum to `delta_pct` exactly. Unpriced records (NULL cost) carry no share.
- `usage.session_window_share` — a session's share = the sum of its attributed deltas, per window
  (`five_hour_pct`, `seven_day_pct`), by `(account, session_id)`. **A materialized view since migration 0023** (the view took ~12 s per
  read): `ingest` runs `REFRESH MATERIALIZED VIEW CONCURRENTLY` on it after the collectors and the repair pass (`src/pg/window-share.ts`;
  `collector_state` key `window-share` holds the outcome), and rebuilds it at most hourly (from all history; `--full` rebuilds it now), so it is up to an hour plus one ingest interval (about 75 min) behind `records` / `quota_samples`
  and a filtered read is an index lookup on the unique `(account, session_id)` index. A manual refresh: `REFRESH MATERIALIZED VIEW
  usage.session_window_share` as the `usage` role. `window_attribution` stays a live view (0023 reads each interval's records through
  the `(account, ts)` index, ~1 s instead of ~13 s). A subagent is a session of its own; a tree's share is the
  sum over a session and its children (`parent_session_id`).

**Residual.** An interval whose `records_cost = 0` moved the window with nothing to blame (the MacBook mirror's lag, a
machine we do not collect, a model without a price). It stays in `window_intervals`, is in no session's share, and
`usage-tracker window` prints it per window (moved, attributed, residual). Last 7 days at deploy (2026-10-30): 1.1 % of the
5 h points and 2.7 % of the 7 d points across the three accounts; per account at most 2.1 % (5 h) and 5.8 % (7 d).

**Limits.** `quota_samples.sampled_at` is the reading's youngest window (the CLI's `sampled_at`, older rows `now - min(window ages)`), so a window observed earlier than its
sibling in the same reading is dated late and its movement can land on later records; nothing in the table says which. The meters move in whole points: a 7-day tick lands in one sampling interval (the gap between two readings, down to about a minute with the 60 s quota agent) and the sessions in the other
intervals get 0, so a single session's 7-day share is noisy and only sums over many sessions (means, lanes, repos) are
trustworthy; the 5 h window ticks more often. Shares are points of *that account's* window and a Max 20x point (`iu`) is
worth several times the dollars of a 5x point: a row summing accounts adds points of different windows (`--account`
cuts it). A cost-weighted split assumes a window moves in proportion to the dollars of the records in it; over the last 7 days
the dollars per 5 h point are stable per account (`me` 1.4, `me2` 1.3, `iu` 4.5–5.1; p10–p90 of 0.95–1.94 for `me`).

**`--days`** keeps the intervals that *end* inside the period, so the first one can reach up to one sampling gap (minutes, longer
while no reading changes) before the cutoff; rows and the coverage line use the same filter and agree.

**Plan.** `EXPLAIN` of `window_intervals` over 7 days (969 intervals) uses `records_account_ts_idx` (`Index Scan ... Index
Cond: account, ts range`) for the per-interval record lookup and runs in about 0.85 s; no new index.

CLI: `usage-tracker window --by session|lane|role|subagent_type|issue|repo|account|model [--days N] [--top N] [--account <id>]
[--format json|plain]` (`make window BY=lane`). `--by model` keys by model family (`claude-<family>-...` is `<family>`, any other model is its own
key) and applies the same cost-weighted split per record instead of per session, so a session that mixes families (an orchestrator with
cheaper subagents) is cut by family; a record without a price carries no share, which `health` now guards (below). First measurement by lane, role and effort:
`docs/reports/2026-10-30-role-window-share.md`.

## Percent of a week (stored weights)

What a session took from the subscriptions, in one unit: **percent of one week of one Max account** (an Ultra week is 2 of them).
List dollars overstate one model family and understate others, so they are not this unit; they stay as they are.

- `usage.account_plans` (`account`, `kind`): each account's plan from `claude-account usage --json`, written by the quota pass.
- `usage.week_weights` (`account_kind`, `family`, `valid_from`, `valid_to`, `pct_per_mtok`, `error_pct`, `rough`, `samples`,
  `measured_at`, `offer_factor`, `offer_from`, `offer_to`): the §Measured weight fit of the 7 d window over the last 56 days, in Max
  weeks per weighted Mtok at the normal rate. `error_pct` is the far end of the 90 % interval in percent of the estimate; over 25 the
  row is `rough`. It can exceed 100: such a weight is close to unknown. A family with tokens in fewer than 40 bins, or an estimate of
  zero or less, stores nothing and its previous row stays open. The first row of a family also covers the period it was measured on.
  Written by `window --fit --store` (`make window-fit STORE=1`) and by `ingest` once a week (`collector_state` key `week-weights`).
- `usage.session_week_share`: `account`, `account_kind`, `session_id`, `day` (UTC), `model`, `family`, `week_pct` (what it took, a dated
  offer applied), `week_pct_normal` (the same at the normal rate: the figure that compares across an offer), `rough`. Both figures are
  NULL, never 0, where a record has no weight (no weight for its plan and family, or older than the first row).

Both are readable by the software-factory's `factory` role. The offer dates and factor live in `src/offers.ts`; a row carries the latest
offer its validity can reach, so extending an offer means changing that list and updating the offer columns of the open rows.
Not covered: usage the accounts' meters saw but no record holds, and accounts paid by use.

## Session events: compactions and skills (Wave 3)

Built in `0013_session_events.sql`: one table, two views.

**Decision.** Compactions and skill loads are rows of `usage.session_events`, not record attributes and not `lane_detail`. A
compaction boundary line carries no usage, so no record exists for it; a record's `raw` is overwritten by the last line of
its request id, and a Skill call is one of several lines of a request; a skill's size arrives on another line than its call.
Counts per session are derived by a view, never stored on `sessions` or `records`. The plan's "a count on the session and
the record that carries it" is met by `session_signals` (the session) and the event's `ts` (which record it sits between).

`session_events`: `PK (source, event_id)`, `source_session_id` (the `sessions` key, `<session>:<agent>` for a subagent, via
`eventSessionKey`), `kind` (`compaction` | `skill` | `tool`), `ts`, `name` (skill: the skill; tool: the tool), `size_chars` (skill: injected text; tool: result text), `detail jsonb`
(compaction: `{trigger, preTokens, postTokens, durationMs}`; tool: `{outcome, kind}`), `ingested_at`. Indexes `(source, source_session_id)` and
`(kind, ts)`. No FK to `sessions`: an event can be written before its session's first record. `event_id` is the boundary
line's `uuid`, the Skill `tool_use` id, or `tool:<tool_use id>` for a tool call.

**Claude Code collector** (`src/collectors/claude-code.ts`, `parseEvents`; fields verified on 2.1.3xx transcripts):
- compaction: a `{type:"system", subtype:"compact_boundary"}` line, `compactMetadata` into `detail`.
- skill call: an `assistant` line whose `message.content[]` holds a `tool_use` named `Skill`; `name` = `input.skill`.
  `input.args` is free text and is never read into an event.
- skill size: the `type:"user"`, `isMeta` line carrying `sourceToolUseID` = the call's id and the text
  `Base directory for this skill: ...`; `size_chars` = total length of its text blocks (a bare string also works). About
  13 % of calls have no such line: `size_chars` stays NULL.
- tool call (`0024_tool_call_events.sql`): every `tool_use` block of an `assistant` line is a `kind='tool'` event, `event_id`
  `tool:<tool_use id>` (the prefix keeps it from merging with the `skill` event of a Skill call, which keeps the bare id),
  `name` = the tool's name (`Read`, `Bash`, `mcp__...`), never its input. A subagent's calls sit in its own session
  (`<session>:<agent>`). Volume: by far the most numerous kind; the views filter by `kind`, and `lane_signals` skips tool
  events in its scan. A block without an id is not counted. History before 0024 has none until `make backfill-events`.
- tool result (`0032_tool_outcomes.sql`): a `tool_result` block of a `user` line (keyed by its `tool_use_id`) is the second half of the
  call's `tool` event: `size_chars` = characters of the result text (a string, or its text blocks joined; images count 0) and
  `detail` = `{outcome: 'ok'}`, or `{outcome: 'error', kind}` when the block has `is_error: true`. `kind` is one of the weekly retro's
  own classes (`toolErrorKind`: blocked sleep, hook denied, file not read yet / not found, edit string not found, input
  validation, timeout, command exit non-zero; first match wins; else `other`), copied from software-factory's
  `retro-transcripts.ts`. `name` stays unset on this half. The result text is never stored. History before 0032 has no
  outcome until `make backfill-events` (transcripts are deleted after 7 days). OpenCode and Codex have none.
- The call and the size are two events with the same `event_id`; `upsertSessionEvents` (`src/pg/events.ts`) merges them
  on conflict (`name`, `size_chars`, `detail` take the present value, `ts` the earlier), in either order, so a size line in a
  later poll completes the row. A row is written only when a merged column differs, so a `--full` re-scan is a no-op and
  `ingested_at` moves on real change only. Events come from the iumac mirror root too.

**Views.**
- `usage.session_signals`, one row per `sessions` row: `session_id, source, source_session_id, lane, account, repo, issue_id,
  effort, parent_session_id, first_ts, last_ts`; `input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens,
  cache_write_1h_tokens` summed from its records (`output_tokens` here includes `reasoning_tokens`, 0041: the model's whole output); `cache_hit_ratio` = `cache_read / (input + cache_read + cache_write_5m +
  cache_write_1h)`, NULL when the denominator is 0; `compactions`, `skill_calls`, `skill_chars`, `tool_calls` (0, never NULL, when none;
  a call without a size adds a call and no chars; `tool_calls` counts every tool call of the session itself, a Skill call included, a subagent's in its own row). A subagent is a session of its own; a tree's figure is the sum over a
  session and its children.
- `usage.tool_outcomes` (0032), one row per `tool` event whose result half arrived (`detail ? 'outcome'`): `session_id, source,
  source_session_id, lane, repo, issue_id, ts, name, outcome` (`ok` | `error`), `error_kind` (NULL for ok), `size_chars`. A call
  without a result yet (an interrupted session) is not listed. This is the factory role's reader of tool outcomes;
  `session_events` itself stays closed to it.
- `usage.lane_signals`, grain `(source, lane, day UTC)`: the same token sums (`output_tokens` includes reasoning) and `cache_hit_ratio` recomputed from the sums
  (never an average of ratios) over the *records* by the record's own lane (a subagent request inside an interactive session
  counts for `subagent`), plus `compactions`, `skill_calls`, `skill_chars` of the events by the lane of their session and
  the event's UTC day. Full join: a lane/day with only events appears with zero tokens and a NULL ratio. An event whose
  session has no row yet is not listed.

**Plan.** Both views read `usage.records_unique`, so the marked gateway-mirror copies count in neither. Synthetic scratch
database (20k sessions, 600k records, 60k events, `ANALYZE`d): `session_signals WHERE last_ts >= now() - 7 days` filters
`sessions` first (1,013 rows), then per session one `records_session_idx` bitmap scan and one `session_events_session_idx`
index scan, so `records` is never scanned whole. The anti join against `record_duplicates` is a hash of the whole (small)
flag table per session: 75 ms with 600 flagged rows, 291 ms with 6,000 (1 %); the cost follows the flag table, not `records`.
Live (`shared`, 2026-10-30, 2,278 flagged rows): the same 7-day filter reads 9,895 sessions in 1.3 s. Fine for the weekly report,
not for a hot path.
`lane_signals` is a rollup: every filter (`day >= ...`) applies after the aggregate, so each read is one pass over `records`
(parallel seq scan, anti join and sort, 0.25 s at 600k rows). That is fine for a weekly report, not for a hot path; no new index.

**Limits.** A compaction counts only if its boundary line reached disk (a session killed mid-compaction leaves none). Only
`Skill` tool calls are `skill` events: a skill the user invoked by slash command appears only as a preload in subagent files and is
not counted. `size_chars` is characters of the injected text, tokens are about chars / 4; it is the size of the skill's
first load, not what a later turn re-reads from cache. The bridge-routed and synthetic filters of the record path do not
apply to events. History before this wave gets its events from `make backfill-events`
(`scripts/restamp-claude-code.ts --events-only`): a full scan of the transcripts (null cursor) that discards the records,
writes only `session_events`, never saves the collector's cursor, does not sync the iumac mirror (it reads the mirror as the last ingest left it, at most 15 minutes old; run an `ingest` first when the MacBook was offline) and may run while the ingest LaunchAgent is loaded (the
upsert is idempotent and merges by id); it prints the events seen, written and the per-kind totals. `make
restamp-claude-code` also re-emits events but is for attribution changes only.

### Measured weight per model family (`window --fit`)

The cost-weighted split above assumes a window moves in proportion to the dollars of the records in it. `usage-tracker window --fit
[--days N] [--account <id>] [--format json|plain]` (`make window-fit`; `src/window-fit.ts`) **replaces that assumption with a
measurement**: per plan and window it regresses the points the window moved on the weighted tokens of each model family. Read-only,
the cost-weighted attribution itself is unchanged and the fit is reported beside it. `--store` keeps the weekly-window weights (§Percent of a week).

- **Observations.** Consecutive readings of one account **from its own usage endpoint** that end in the period, quiet ones (0 points)
  included: dropping them would leave only stretches with points and inflate every slope. Statusline and peer copies are left out: several
  sessions report the percentage they cached, so those series flap and every bounce up reads as usage (before 2026-12-10 two weeks of one
  account summed to more than 2000 points; `window_intervals`, and so the cost-weighted shares above, still count those). A drop inside a
  window is the provider resetting it: 0 points, the climb after it counts. The intervals are summed into 3 h bins per account and window
  (`y` = points moved, at the normal rate: an interval that ends inside a dated offer of `src/offers.ts` is divided by its factor); the Max
  records inside each interval give the bin's weighted Mtok per family. A bin with no Max record is left out; a family with no tokens in
  the period has no column. The accounts of one plan (`usage.account_plans`) are one fit, each account's bin an observation of its own;
  an account with no known plan is its own.
- **Weighted Mtok** = (input + 5 x (output + reasoning) + 1.25 x 5 m cache write + 2 x 1 h cache write + 0.1 x cache read) / 1e6: the ratios of the
  catalog's list prices, so a window that followed API prices would give every family the same figure, and one that counted tokens alike
  would weigh cache reads like input.
- **Model.** Least squares through the origin, one column per family (`claude-<family>-...`): `y = sum over families of weight x weighted Mtok`.
  The 90 % interval is the 5th to 95th percentile of 2,000 bootstrap resamples of the bins; the generator is seeded by account and
  window, so a report is a function of the database alone. A family whose interval reaches zero or below prints
  `not determined yet (n weighted Mtok)`; the others print their weight, interval, weighted Mtok and the weight relative to the middle tier
  (`sonnet`, `REFERENCE_FAMILY`; "-" while either side is undetermined).
- **What it cannot separate.** Models that always run together (a family that only ever runs as the subagents of another, a day when one
  family is used and nothing else) make columns collinear: their intervals are wide or undetermined, and the fit says nothing about their
  split. The 7 d meter moves in whole points, so its fits are coarser than the 5 h ones; a family with few weighted Mtok stays undetermined
  until it has more. It measures tokens against points, so it does not need a price, and an unpriced model still gets a column.
- **Output.** `--format json` is `{days, account, rows}`; each row is `{account, win, family, weightedMtok, ptsPerMtok, low, high,
  determined, relativeToReference, bins, samples}` (`account` is the plan the fit pooled). The same rows are `tables.weights` of the weekly report (for the report's ISO week), so a chart
  of the weights over weeks needs no new query.

## Weekly report

`usage-tracker report weekly [--week YYYY-Www] [--top N] [--format md|json] [--out <dir>]` (`src/weekly.ts`; exports
`weeklyReport(sql, {week})`, `formatWeekly`, `parseIsoWeek`, `FINDING_THRESHOLDS`). Read-only, nothing stored: both
weeks are recomputed on every run (the record of changes is a tracked file, §Finding changes). One `REPEATABLE READ` snapshot covers both weeks.

**Duration.** Every phase logs one stderr line (`weekly: loadWeek current shares 1.1 s`, `weekly: fitWeights 1.2 s`); jobrun's history holds only the total. Measured on a copy of the database for 2026-W50 (12,332 intervals, 1.8 M records): `loadWeek` 3.4 s per week (shares 1.1 s, signals 1.1 to 1.6 s, the rest under 0.2 s), `fitWeights` 224.3 s before the change and 1.2 s after, 230.8 s and 8.5 s in total, output byte-identical. The cost was one statement: `fitWeights`' join onto `usage.records` was planned as a hash join on `account` alone with every pair filtered on `ts` (about 10^9 comparisons, `records_account_ts_idx` unused); it now reads the records through a fenced `LATERAL` (`OFFSET 0`), one index range scan per interval.

**Range.** An ISO week is Monday 00:00 UTC to the next Monday, `[from, to)`; default = the last full week before now. The previous
week gives the deltas. `window_attribution` / `window_intervals` are filtered on `to_at` in range (like `window --days`: the first
interval can reach back one sampling gap), `session_events` by `ts`, `lane_signals` by `day` (weeks are whole UTC days), sessions by
`first_ts < to AND last_ts >= from`. **Session counts and per-session means** (subagent-effort, role-tier, compaction-rate, the `sessions`
column) come from the Claude Code sessions *active* in the week plus any session with an attributed share; a session with no
attributed share counts with 0 points, so a mean is never biased up by dropping the idle ones. "Window data" is decided **per window**
from `usage.quota_samples` in `[from, to)`, with the `window_intervals` predicate (a reading of a window has that window's pct *and*
`resets_at`; a 5h-only sample is no 7d reading): readings without movement are a measured 0, no readings of a window are unknown
(that window's points, deltas and coverage are null/`-`, never 0). Attribution rows without a session (NULL id or no `sessions` row)
keep their points in the lane/role totals and the coverage but are no session: not counted, not in the top sessions.
"Claude data" = any `records_unique` row with `source='claude-code'` in the week. Records are read only through `usage.records_unique` (request counts per lane). Cache ratio and
compactions are Claude Code only (`source = 'claude-code'`); the ratio is recomputed from the token sums.

**Sections, in order.** Verdict (5h/7d points moved and attributed, residual %, top lane and its share of the attributed 7d points,
week-over-week change of the moved totals; with no window data in the previous week it says so and every delta is `-`/null),
share of the 5h and 7d windows by lane, factory role, subagent type (each: this week, previous, delta; top N by 7d points, ties by
5h), skills, cache hit ratio and compactions by lane, top sessions by 7d points (`--top`, default 10, only sessions with attributed points; short id = first 8 characters, `<parent8>:<agent6>`
for a subagent), the window weight per model family (§Measured weight per model family; account, window, family, points per weighted Mtok with its 90 % interval, weighted Mtok, weight against the middle tier), findings, coverage. **Skills have no window share**: a session loads several skills and its points cannot be split
between them, so the table is loads, characters and average size per skill from `session_events kind='skill'`; the average is over
the loads whose size was seen. A skill name is untrusted free text: it is shown only if it matches `^[A-Za-z0-9][A-Za-z0-9:_-]{0,60}$`
(no dots, so no hostnames or addresses), otherwise it is grouped under `(other)`; aggregation uses the original name and only the exported
label is merged, and an unsafe name is never a finding subject. An empty week renders a verdict and the coverage only.

**Findings.** Each has a stable `id = <rule>:<subject>`, a measured `claim`, exactly one `proposal` (names the file kind it belongs to)
and a `metric {name, value, unit}`. The thresholds are `FINDING_THRESHOLDS` (`weeklyReport` takes an override for tests):

- `skill-size:<skill>`: at least 20 loads in the week and an average size of at least 8,000 characters; metric `avg_size_chars`.
  Proposal: trim the skill in dotfiles.
- `subagent-effort:<subagent_type>`: at least 10 sessions and a top-3 rank by 7d points among the typed subagents (the `(none)` row
  is not a type); metric `window_7d_pts_per_session`. Proposal: lower the type's default effort in its subagent definition.
- `role-tier:<role-or-lane>`: the role (or lane, not `subagent`) holds at least 20 % of the attributed 7d points, has at least 5 Opus
  and 5 Sonnet sessions (by `sessions.model`) and the Opus mean 7d points per session is at least 2x the Sonnet mean; metric
  `opus_vs_sonnet_mean_7d_ratio`. A role and a lane of one name are one finding, the role wins. Proposal: default it to a Sonnet-class
  model (roles in software-factory `config/roles.json`, lanes in dotfiles `config/claude-effort.json`).
- `compaction-rate:<lane>`: a main lane (`interactive`, `wave_mother`, `lead`, `worker`, `fan_worker`) with at least 5 sessions and at
  least 0.5 compactions per session; metric `compactions_per_session`.
- `cache-ratio:<lane>`: a main lane with at least 200 requests and a cache hit ratio below 0.90; metric `cache_hit_ratio`.
- `cache-zero:<workflow>/<model>`: a gateway workflow and model group (`source='gateway'`) with at least 140 calls in the week, a median prompt above the model's minimum (512 for `claude*`, 1024 for `gpt*`; other families are not judged) and no cache read at all (`zeroCacheGroups` in `src/report.ts`; groups in `ZERO_CACHE_ALLOW` are skipped); metric `cache_read_tokens` 0. Proposal: move the fixed instructions into a cached system block in agent-workflows. The claim prices the group's prompts at list price as uncached input.

**Effect tracking.** The same rules run on the previous week. A finding in both weeks prints `prev -> now (delta)` of its metric
(`trend: recurring`), one only in this week is `new`, one only in the previous week is listed under Resolved with its last value.
Every rule but `cache-zero` needs Claude data in the week (`cache-zero` needs gateway records in it), and the window rules (`subagent-effort`, `role-tier`, both 7d) also need 7d readings: a rule
not measured this week lists last week's findings under **Unknown** (`unknown` in the JSON), not Resolved; a rule not measured last week
makes a present finding `unmeasured`, not `new`. 5h readings never stand in for 7d ones. An empty current week still renders Findings (Resolved, Unknown) before the coverage.

**Output.** Markdown by default (minimum table separators); `--format json` is `{week, from, to, previous, empty, verdict, tables (lane, role, subagentType, skills, cache, topSessions, weights),
findings, resolved, unknown, coverage}`. `--out <dir>` also writes `<dir>/<week>.md` and `<week>.json` (temp file + rename) and prints the
paths to stderr; the directory is created or chmod'ed `0700` and the files are `0600`. Every string that came from the database goes through `clean`: URLs and secret references become `(ref)`,
anything with an `@` becomes `(address)`, so a report never carries a host, a token reference or an address. Account ids are fine.

**Limits.** Same as §Window share: the 7-day meter moves in whole points, so single-session shares are noisy and only sums are reliable.
Quota readings start 2026-10-24, so every week before 2026-W44 is partial and 2026-W43 has no previous week with window data.

### Finding changes

Decision (Wave 5): the change that answers a finding is recorded in the tracked file `docs/finding-changes.json`, not in a table. A
`findings` table would store what the report recomputes from the data every week (the metric, both weeks) and would need a second
writer; the only fact that is not derivable is "which change answers which finding", and a reviewable, versioned file holds that.
`src/changes.ts` parses it strictly (a malformed entry throws with its index, so a typo never silently drops a change); the CLI passes
`loadChanges()` to `weeklyReport({changes})`, which defaults to none, so a report stays a function of the database alone in tests.

An entry is `{finding, status, date, ref, summary}`: `finding` is the id as the report prints it; `status` is `landed` (a change is in
place, `ref` = `<repo>@<short sha>` required), `declined` (looked at, no change, `summary` says why) or `handed-off` (another owner lands it,
the owner adds a `landed` entry when it does); `date` is the UTC day it landed or was decided. At most one entry per finding and day;
a finding can have several over time (a change, then a replacement). Whoever lands a change adds the entry in the same commit
sequence as the change, in this repo.

The report prints each entry under its finding (also under Resolved and Unknown): `Change: landed 2026-10-30 (dotfiles@0b0e61d): <summary>`
plus its exposure to the covered week against the previous one: `full` (both compared weeks ran under it), `partial` (it landed in one of
them; `cleanFrom` names the first report whose two compared weeks both ran wholly under it, two weeks after the change's week) or `not-yet` (it lands after the covered week); only `landed` has one. Entries whose
finding is not listed that week (declined, handed off, or a finding long gone) go under **Changes without a listed finding**; the JSON
carries `changes` on every finding and `otherChanges` at the top. The effect itself is the metric's `prev -> now` under the same id;
whether it is enough, and a revert or replacement, is judged by the reader (Wave 6), not by the report; a later entry for the same id does not
mark the older one superseded. `loadChanges` throws on a missing or malformed file (the report must not silently drop its changes); a day must be real
(`2026-02-30` is rejected), a finding id may not hold an address or a reference, and a summary goes through `clean` in both outputs (it is an authored, reviewed file: keep hostnames out of it, `clean` does not catch bare ones)

## Repair and session evidence

`repairAttribution(sql, { dryRun, full })` (`src/pg/repair.ts`; `make repair [DRYRUN=1] [FULL=1]`, `ingest` runs it after the credit
pass at most hourly under `collector_state` key `repair`, skipped for `--source` and injected collectors, a failure is logged) recomputes
`repo`, `workspace`, `model` and `issue_id` of `usage.records` and `usage.sessions` with the current rules, for the sources that bypass
the writer (the agw gateway, agent-workflows) and after a rule change. Ongoing passes cover the last 3 days, `FULL=1` everything.
Set-based over distinct value tuples: the mapping is computed in TypeScript for the distinct `(source, project_raw, workspace,
caller, origin, workflow, purpose)` tuples and the distinct `(model_raw, model)` pairs, then applied with `jsonb_to_recordset` joins in batches
of 1000. An UPDATE touches a row only when a value differs (a second run changes 0), changed records get a new `ingested_at` so Argo
sees them, no cost column is ever written, a non-NULL workspace or `issue_id` is never overwritten, a NULL classification keeps the
stored repo, except a stored throwaway directory name or a glob or placeholder (`*`, `$REPO`, `<repo>`, read off a tool command), which is erased (records and sessions; the agw gateway stamps the
checkout's directory name, and the attribution guard would fail on it); a `session_repo` verdict naming one becomes `none`. Order: (1) that erase, rule a/b, model, session renames, (2) session evidence, (3) the evidence, then rule c/d for what is still
NULL, the workspace fill, `issue_id`, and `usage.flag_cutover_duplicates()`. Stages 1 and 3 are separate transactions (the transcript
scan holds no row locks). `--dry-run` runs the same stages in one transaction and rolls it back; it prints the per-field change counts and
the records and cost per repo before and after. The writer keeps a stored `repo`, `workspace` and `issue_id` when a collector reports NULL.
The model repair changes `model` only: `make reprice` is what would price a row whose normalized model now has a price.

**Gateway sessions** (stage 1): `source='gateway'` rows are written by agw without a `session_id`; each carries its session key in
`lane_detail.session` (the modelpick and hermes rows have none and stay unlinked). The pass upserts one `usage.sessions` row per key
(`source='gateway'`, lane and billing of the earliest row, the other attributes their first non-NULL value in time order) and sets
`records.session_id` (new `ingested_at`). An existing session only widens `first_ts`/`last_ts` and fills NULL attributes; the sessions'
repo and `issue_id` then follow the normal session stages. The result counts `gatewaySessions` (created) and `gatewayRecords` (linked). **OpenCode leads** (stage 1, after the gateway sessions): a `gateway` row with caller `oc` and key `lead-<n>-<k>` on lane `other` becomes lane `lead` (`lane_detail.role` `lead`) with issue `<n>`, and so does its session once it has such a row; rows on other lanes, non-oc rows and `ses_<id>` keys stay. The result counts `gatewayLeads`. The first run after a deploy needs `FULL=1`: the ongoing pass covers the last 3 days only.

**issue_id** is the factory issue number: `lead-<n>-<k>` in `session_env.factory_session` (joined by `source_session_id`) and
`SourceRoot/worktrees/<repo>/factory-<n>-<k>` paths give `<n>`; a subagent session inherits its parent's, records take their session's.

**Session evidence** (`src/pg/session-repo.ts`, `usage.session_repo`, migration 0016): for claude-code sessions whose repo is still
NULL (a deleted UUID worktree under `~/.local/state/{agent-gateway,sideclaw}/worktrees`, the bare home or `SourceRoot`) the transcript
is located with the claude-code collector's roots (`<id>.jsonl`, subagent `<parent>/subagents/agent-<id>.jsonl`) and, in this order:
`git-sha` (the first prompt has `git diff [--flags] <sha>...HEAD`, resolved with `git cat-file -e` across SourceRoot, IuRoot and the
two archived IU repos, one lookup cache per run), `transcript-paths` (`SourceRoot`/`IuRoot` paths in tool inputs through
`classifyRepo`, winner with >= 60% share and >= 3 hits), `parent` (the parent session's repo), `neighbor` (same
`lane_detail.workflow`, first record within 15 minutes of resolved sessions that all agree: review synthesis prompts carry no sha; only direct evidence counts, never another neighbor verdict, migration 0020 reset the chained ones),
`none` (scanned, nothing found: stored with a NULL repo so it is not scanned again). A session without a transcript on disk gets no
row and is retried. Only sessions without a row are scanned; ongoing passes look at the last 3 days, `FULL=1` at all.

## Hourly cube

`usage.records_cube` (migration 0034) is `records_unique` summed per UTC hour and every dimension Argo's Explore page filters or
groups by: `source`, `lane`, `tool`, `step` (the agw workflow's step), `model`, `model_class`, `effort`, `repo`, `workspace`, `billing`,
`account`, `api_key`, `machine`, `outcome`, `issue_id`. Sums: `calls`, `unpriced_calls` (ok, with tokens, no price), the token kinds (both
cache writes in one), `duration_ms` over `timed_calls`, `cost_usd`. 1.9 million records are about 90,000 rows. A question about one
session, a latency percentile or `lane_detail` still reads the records.

- **Never behind.** `records_hourly` holds the stored hours. Statement triggers on `records` and `record_duplicates` append the hours a write
  touched to `hourly_dirty` (no writer can skip them, the gateway and a manual fix included); the view sums those hours live and takes the rest
  from the table. `usage.refresh_hourly()` stores them; `ingest` runs it last of the writers (`src/pg/cube.ts`, pass `cube`). A failed refresh
  makes reads slower, never wrong: a marked hour costs a read about 4 ms, and only when it is inside the asked range (`usage.sum_hour`, the one
  definition of the sums, is inlined per hour; 0036). `repair` and `reprice` on the CLI refresh too, as they can touch every hour.
- **The log is append-only on purpose.** A refresh deletes the marks it sees; the mark of a transaction still open is invisible to it and
  survives. One row per hour with `ON CONFLICT DO NOTHING` would lose that write.
- **`usage.model_class(model)`** drops version, date and release words: `claude-sonnet-5-6` and `claude-3-5-sonnet` are `claude-sonnet`,
  `deepseek-v4.1-flash-1214` is `deepseek-flash`. NULL for no model and for `<synthetic>`. `make stats BY=model_class` reads it too.
- **Changing `tool_of`, `model_class` or `sum_hour`** changes no stored hour: the migration must also mark every hour
  (`INSERT INTO usage.hourly_dirty SELECT DISTINCT date_trunc('hour', ts, 'UTC') FROM usage.records`) and refresh. `TRUNCATE` fires no mark.
- **`effort`** is what the request asked for; `default` is a text call that named none (the model's own default ran). NULL: a path without an
  effort (audio, images, embeddings, decisions), or a row older than its source's capture (Claude Code mid-October 2026, the gateway
  2026-12-22). History is not guessed.
- **Guard:** `health` fails when over 2 % of the last day's text calls have no effort (it names the callers) or when the cube and the records
  count different calls over 7 days.

## Attribution health

`make health` / `make verify` additionally exit 1 when a `repo` of `usage.records_unique` in the last 7 days is not a known repo
(listed with its rows), or when more than `REPO_NULL_SHARE_LIMIT` (10%, `src/report.ts`) of the last 7 days' tokens have a NULL
repo (the heaviest `source | project_raw` shapes are printed, UUID worktree names folded). A new source, directory or rename that the
rules do not map therefore fails loudly instead of falling out of Argo's project dimension.

**Unpriced models.** `health` (and so `make verify`) also exits 1 when a model has more than 100 Max records of the last 7 days with a NULL
`cost_usd` (`unpricedMaxModels`, `UNPRICED_MAX_LIMIT` in `src/report.ts`; the `<synthetic>` placeholder is no model and is skipped). Max records carry
the cost-weighted window share, so an unpriced model silently gets none and the shares of the others inflate. The fix is the model's alias in
`src/prices/aliases.ts` (the catalog must list it), `make prices-sync`, then `make reprice`.

## Spend pace

`health` also prints a `pace:` line on stderr for spend on its way past a limit (`paceWarnings`, `src/pace.ts`). It is a warning only
and never changes the exit code: what to do about an overspent credit is the account picker's and the owner's call. Both projections are
linear.

- Credit: each open `usage.credit_cycles` row (`closed_at` NULL, `cycle_end` in the future) at least 3 days old, when `metered_usd` plus
  the `usage.platform_cost` per day of the 7 complete UTC days before today times the days left exceeds `grant_usd` (a cycle whose spend stopped never warns).
- IU key: each registered key with portal data, when the 7 day burn of `make budget` times 30 exceeds the key's rolling 30-day limit.

## Prices (U3)

No hand-kept prices. `usage.compute_cost(model, ts, input, output, cache_read, cache_write_5m, cache_write_1h[, reasoning,
grain, reported])` and `src/prices/cost.ts` (`costFor`) apply, in this order:

1. provider-reported cost, verbatim (`cost_source = 'reported'`);
2. an override with `supersedes_prices` whose `[valid_from, valid_to)` contains `ts`;
3. the `prices` row of the aliased catalog key in force at `ts` (alias missing: the model string itself is the key). Before
   the model's first row, that first row stands in (a launch price is the best estimate for the first hours);
4. any other override for the model (fills a model the catalog does not price);
5. NULL with `cost_source = 'none'`. **Never $0** for an unknown model.

`usage.price_at(model, ts)` returns the winning schedule (and `in_force = false` for the before-first-row case).
Within a schedule: base rates, then the **tier** whose `above_tokens` the prompt (input + cache read + both writes) exceeds
(message grain only: a session row sums many requests), then **off-peak** rates inside a window, then unpublished cache rates
fall back (read -> input, write 5m -> input, write 1h -> write 5m). Tiers and off-peak replace only the kinds they list.
Windows are UTC `HH:MM-HH:MM`, `[start, end)`, an end not after the start wraps midnight (`10:00-00:00` is 10:00 to midnight,
`00:00-00:00` is all day), weekdays ISO 1-7. The TypeScript and SQL implementations are tested against the same fixtures.

`prices`: rates in USD per 1M tokens as exact decimals (`input`, `output`, `cache_read`, `cache_write_5m`, `cache_write_1h`;
NULL = not published; `input`/`output` are CHECKed `> 0`), `batch jsonb` (informational), `tiers jsonb`, `off_peak jsonb`,
`source` (`litellm`|`openrouter`|`seed-git`), `source_ref` (URL or commit sha), `fetched_at`.

**Sync** (`make prices-sync`, daily 04:20 via `make install-prices-agent`, label `com.jkrumm.usage-tracker-prices`): reads
LiteLLM's `model_prices_and_context_window.json` for the catalog keys our aliases reference (OpenRouter's `/api/v1/models`
for keys written `openrouter:<id>`) and writes a new row, `valid_from = fetch time`, only when a rate, tier or off-peak value
changed. A key that vanished upstream, lost its input/output price, or lost a previously published cache rate is an error
line, keeps the previous row, and makes the run exit 1. Per-token floats become per-1M decimals by shifting the printed
decimal point, so there is no float drift. OpenRouter time-of-day `overrides` map to an off-peak window when they share one
rate set; endpoint-level `input_cache_write_1h` is not fetched (no OpenRouter-sourced alias needs a cache write).

**History** (`make prices-seed-history`, one-off, idempotent): a blobless, history-limited clone of BerriAI/litellm in a temp
dir, the file at the last commit of each UTC day from 2026-04-01, the same only-on-change rule per aliased model,
`valid_from` = commit time, `source = 'seed-git'`, `source_ref` = sha. The clone is killed above 600 MB.

**Aliases** (`src/prices/aliases.ts`, written by sync): `exact`, `suffix` (`[1m]`), `data` (chosen against measured spend),
`manual`. `deepseek-v4.1-flash` (the most-used DeepSeek model here) maps to LiteLLM's first-party `deepseek/deepseek-v4-flash`:
LiteLLM has no `deepseek/` key for 4.1, `coralbricks/deepseek-v4.1-flash` lists input at 0.01 USD/M and OpenRouter's aggregate
`deepseek/deepseek-v4.1-flash` is 0.045/0.50, while IU's gateway measured 0.30/1.20/0.006 (peak) and exactly half off-peak,
which is what the first-party entry and its off-peak windows say. IU's portal stays the cost truth for `billing=api_key`
rows; the catalog price is an estimate there.

Not aliased (cost stays NULL or provider-reported): null model (athena-teamchat, cost reported), `v3`,
`gpt-4o-transcribe` and the other transcribe/TTS models, `<synthetic>`, `flash-v2.5`, `decision-1`, `clef`, `gemma4-agent`
(local, free), `gemini-3.1-flash`, `gemini-3-flash`, `gemini-4-argon`, `deepseek-v4p1-flash`, test strings. `glm-5.1`, `glm-5.2`,
`mimo-v2.5-pro`, `nemotron-*`, `qwen3.7-max`, `gemini-3-pro-preview`, the `gpt-image-*` models and `pplx-decider-v1-27b` have no catalog key either
and are priced by overrides. Aliased models cover 98.3% of rows and 99.9% of recorded
cost.

### IU-specific knowledge: the writer and `price_overrides`

What the retired `src/pricing.ts` encoded that the catalog does not, and where it lives now. `price_overrides` accepts rates,
tiers and off-peak windows; an override replaces the **whole** schedule (restate tiers and windows it should keep), and
`supersedes_prices` makes it beat the catalog inside `[valid_from, valid_to)`.

- **Writer rules** (`src/pg/writer.ts`, not prices): `REASONING_FREE_BEFORE` (IU billed no `gpt-5.6-terra` reasoning tokens
  before 2026-10-16T08:55Z; the column is written 0 and the count kept in `raw.reasoningTokensUnbilled`, which `reprice` therefore
  respects) and `IGNORE_REPORTED_COST` (`sonar`: the vendor's cost includes search fees IU does not pass on, so
  `cost_reported_usd` stays NULL and tokens price it; for the gateway's own rows a trigger does the same, migration 0028).
- **Migration `0005_price_overrides_iu.sql`**, derived by comparing every `PRICING` entry with the catalog schedule in force on
  2026-10-30 (effective rates after the cache fallbacks, tiers, off-peak). Models the catalog prices identically got no row.
  `valid_from` 2026-01-01 (before the first record), every row carries a `reason` citing the measurement:
  - IU-measured, superseding: `hy3` 0.14/0.58/0.035, `kimi-k2.7-code` 0.95/4.0/0.19 (OpenRouter 0.56/3.1), and without a catalog
    key `glm-5.1`, `glm-5.2`, `mimo-v2.5-pro`, `nvidia-nemotron-3-super-120b-a12b`, `nemotron-3-ultra`, `qwen3.7-max`. Cache
    writes bill as input (column NULL, the fallback agrees); `qwen3.7-max` and the nemotron super model price cache reads at the
    input rate (no caching observed).
  - **DeepSeek is the catalog's again (`0006_drop_deepseek_overrides.sql`).** 0005 also carried `deepseek-v4-pro`,
    `deepseek-v4-flash` and `deepseek-v4.1-flash` (with a 16:30-00:30 UTC window). Measured against the portal over 2026-09-26..10-30
    the catalog schedule fits better (`deepseek-v4.1-flash` 0.96x of the portal vs 1.39x with that window, `deepseek-v4-pro`
    0.89x vs 1.18x; `deepseek-v4-flash` is too thin to fit, 7 days and $2.72), so 0006 deletes the three rows and `reprice`
    moved 46,617 rows. Weekday/weekend off-peak windows come from the catalog and follow its changes.
  - List-price carry-overs that fill a gap and yield to a later catalog entry (`supersedes_prices = false`):
    `gemini-3-pro-preview`, `gpt-image-2`, `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`.
  - Kept on the catalog (identical effective rates): `kimi-k2.6`, `glm-5.3-flash`, `minimax-m3`, `sonar`, the Claude, Gemini 3.5/3.8 and
    GPT-5/6 models. Claude Haiku 5.5 differs only in the 1h cache write (catalog 0.20 / tier 1.00, the published figure; the old
    file billed it at the 5m rate), which is the catalog's to say.
  - `src/prices/iu-overrides.test.ts` prices known pairs to the micro-dollar against costs computed with the old `computeCost`.
- **Not ported:** the `FAMILY_PRICING` tier fallback (an unpriced Claude id is NULL until the catalog prices it) and free local models
  (`gemma4-agent`: an override cannot be 0, so it stays `cost_source = 'none'`). Claude/Gemini via Bedrock/Azure remain list-price
  proxies of unknown accuracy against IU's EU rate.

### Duplicates

Measured against the portal, the audio gateway (and the image gateways behind it) were counted twice: the usage-tracker collector
read the gateway's own log (`audio-gateway`, machine = the host's hardware label, `audio-gateway-vps`) and the gateway also pushed
every call to Argo (`audio-gateway-mini`, `audio-gateway` with machine `mini` or `vps`). The backfill carried both stores, so one
call is two rows with the same key, model and token counts at timestamps milliseconds apart (the push lumps reasoning into
`output_tokens`, the collector keeps it apart, so the rule compares `output + reasoning` and both cache writes as sums).

- **Rule `gateway-mirror`** (`usage.flag_gateway_duplicates()`, migrations 0007, 0008 and 0009): `billing = 'api_key'` rows of the sources
  `audio-gateway`, `audio-gateway-mini`, `audio-gateway-vps`, `image-gen-gateway`, `image-gateway`, from different `(source, machine)`
  stores, same `api_key` and `model`, equal input, output + reasoning, cache read and cache writes (not all zero), at most 10 s
  apart, are one call. The lower id is kept, the others are written to `record_duplicates(record_id, duplicate_of, rule)`.
  **The matching is per store pair (0009):** rows are walked in `(ts, id)` order and a free row takes, from every other store,
  the earliest free later row of the same signature, so a call is one row per store and every row is in exactly one call; a row
  is never both an original and a duplicate, and two identical calls of one store never merge (the interleaved
  `X_a, Y_a, X_b, Y_b` marks exactly two rows; 0007/0008 paired `b -> min(a.id)` and marked three). A call recorded by three
  stores keeps one row and marks two (22 gpt-image calls, $0.86 of marks that a strict one-pair-per-row rule would drop). Rows already in a pair are skipped, so the function
  is idempotent; `scripts/backfill-argo.ts` runs it after its write loop. 2,278 rows, $72.34 (2026-10: $31.2) on the personal
  key, the same rows before and after 0009 (13 rows only changed which row of their call is named as the original). All of
  them are retired sources.
- **Cutover rules** (`usage.flag_cutover_duplicates()`, migration 0018, called by the repair pass, idempotent): the agw inference gateway
  (`source = 'gateway'`) reports calls two older stores still report. `gateway-hermes`: `hermes` rows from the first gateway row with
  `lane_detail.caller = 'hermes'` on (2026-11-02; identical cache_read per day), `duplicate_of` that first gateway row.
  `gateway-cutover`: `agent-workflows` rows whose `run_id` has a gateway row with `raw.status = 200` and `raw.usageReported = true`
  (about 390 rows), `duplicate_of` the run's first gateway row. Undo: `DELETE FROM usage.record_duplicates WHERE rule IN
  ('gateway-hermes', 'gateway-cutover')`.
- **Cutoff** (migration 0017): `records_unique` also hides rows before `2026-06-15 00:00:00+00`. They stay in `usage.records`
  (51,095 rows at the time) and `window_attribution` / `window_intervals` read the table directly; a later migration that replaces
  the view moves or removes the cutoff.
- **Nothing is deleted.** `usage.records_unique` is `records` without the marked rows; `budget` and `stats` read it, `sources`/`health`
  count raw rows. Undo: `DELETE FROM usage.record_duplicates`. Other readers of `usage.records` (the dashboard) must read the view to
  agree with the portal.
- **Not duplicates:** the scan of every `api_key` pair (same key and model, identical token counts, within 10 s, different source or
  machine) found only this family. Between `agent-workflows` and the collectors (`athena-teamchat`, `agent-gateway-*`, `opencode`,
  `claude-code`, `hermes`, `research-gateway`) it found none: see `docs/reconciliation/2026-10-30-portal-actuals.md`.
- **One writer per call.** A call made by an agent-workflows step is recorded by agent-workflows only. A collector must never read a
  store that agent-workflows workers write (its OpenCode state lives in `~/.local/state/agent-workflows/opencode/`, not in the
  `opencode` collector's `~/.local/share/opencode/`). `athena-teamchat` rows carry no model, so the overlap check for the team key is
  the per-model tie-out against the portal (agent-workflows alone reaches the portal figure for every model it names).

`reprice` (`make reprice [MODEL=] [DRYRUN=1]`) re-applies `compute_cost` to stored rows in one `UPDATE ... FROM LATERAL`: rows with
`cost_reported_usd` are never touched, a priced row whose model has no price today is kept, `ingested_at` is not moved.

**Costs that changed in Wave 2.** History is not repriced, with three exceptions. The backfill priced every row through
`usage.prices` (catalog plus overrides), not the retired `src/pricing.ts`; migration 0006 repriced 46,617 DeepSeek rows; and 4,217
rows ($69.65 in the old store, e.g. `v3` ElevenLabs without token counts) now carry NULL cost, `cost_source = 'none'`, because no price
exists. `cost_reported_usd` is verbatim. The previous costs stay readable in the SQLite archive `~/.local/share/usage-tracker/usage.db`
and in the untouched VPS table `argo.usage_record`.
