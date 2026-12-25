# usage-tracker — collector internals and gotchas

*Source-specific mechanics, retired-source history and the sharp edges each collector hit. Every collector*
*emits `UsageRecord`s; `ingest` writes them through `src/pg/writer.ts` into the Postgres `usage` schema*
*(`docs/usage-schema.md`) and keeps each collector's cursor in `usage.collector_state`.*

## Source-specific notes

### Claude Code billing classification

The `claude-code` collector keeps every assistant row, whatever the model id —
a `ca <model>` session or an agent-gateway `iu` worker on DeepSeek leaves the
transcript as its only record. (Until 2026-09-07 the collector dropped every
non-`claude-*` and `-eu` row, assuming the LiteLLM bridge had logged it; with
the bridge gone that silently lost ~3.7k `glm-5.3-flash` rows in one week.) The
one remaining guard is historical: rows before `LITELLM_BRIDGE_CUTOFF`
(`src/models.ts`, 2026-07-08 — the bridge log's last real request) with a
bridge-shaped id are still skipped, because the `litellm` source already holds
them and a `--full` backfill would otherwise double-count. `billing = 'unknown'`
never occurs for this source.

Billing never comes from the model name. A bare `claude-*` model can come from
either the `c` (Max) or `ca` (IU-direct) launcher, and that's true for a
subagent as much as the top-level turn: a subagent inherits its parent
session's `ANTHROPIC_BASE_URL` and can run a different model (e.g. `Explore` on
Haiku inside a `ca` session), sharing that session's `sessionId`.
`classifyBilling()` (`src/models.ts`) resolves this with the real signal:
`dotfiles/hooks/notify.ts` logs `{ event: "session_env", session, base_url }`
once per `SessionStart` to `~/.claude/logs/YYYY-MM-DD.jsonl` (pruned after 3
days) and the writer joins a record's `sessionId` against it — a non-empty
`base_url` means `billing = 'api_key'` (IU-paid), empty means `max`.

The join runs through `usage.session_env` (`session`, `base_url`, `lane`, `account`, `factory_role`, `factory_session`, `seen_at`), because terminal
panes outlive the 3-day retention. `runIngest` primes `models.ts` with the whole table
(`useStoredSessionEnvs`); the first lookup (`getSessionLane` in the claude-code / opencode collectors) scans the
local and mirrored log dirs and merges them on top, a log entry winning for the same session (a resume's latest
SessionStart is the truth). The scan stays lazy so it lands after the iumac log mirror is synced. After each
collector and BEFORE its batch is written, `ingest` upserts the lines the logs added or changed
(`pendingSessionEnvs` → `upsertSessionEnv`), so the writer's billing / account lookups, which read the table,
see them; unchanged lines are not rewritten. A stored row with a NULL lane still counts as "line exists". When
there is no line anywhere (never logged, or pruned before it was stored) the id decides the only way it can: Max
serves nothing but bare `claude-*` ids, so a non-Anthropic or `-eu` id is `api_key` and a bare Claude id defaults
to `max`.

**Account (Max iu/me/me2).** The same line carries `account` (the registry id resolved from `CLAUDE_CONFIG_DIR`;
absent on the oldest lines, `a`/`b` before the rename — `parseAccount()` maps those to `iu`/`me` everywhere an id
is read). `records.account` is derived by `resolveAccount()` next to `classifyBilling`, in the writer: a `max` row
takes the `account` its source carried in `raw`, then its session's logged account, else `iu`; `api_key` and every
other non-Max row is NULL. A later line without `account` never erases a stored one (`upsertSessionEnv`).
`billing` is unchanged — account is a separate dimension. Both accounts share one `projects/` and `logs/` dir.
`stats --by account` and `billing-audit` show the split.

`<synthetic>`, the zero-token model id of an API-error row, is the exception to
the id rule: it is not a served id, so it follows the session `base_url` and
defaults to `max`. (Before, it counted as non-`claude*` and billed `iu` inside
Max sessions.)

The `-eu` suffix (`claude-sonnet-4-6-eu`) is the IU gateway's EU-routed twin of
a Claude model, same rate card — `normalizeModel` keeps stripping it because it
is still live: Hermes fails over to it under throttling.

Backgrounded subagents (the TUI's "Backgrounded agent") don't write into the
parent's flat transcript file at all — Claude Code gives them their own file
under `<project-dir>/<sessionId>/subagents/agent-<id>.jsonl`, same `sessionId`
inside, and `isSidechain`, `agentId` and (mostly) `attributionAgent` on every line; the collector turns those into a session of
the subagent's own, linked to its parent (`docs/usage-schema.md` §Parent links). `listJsonl()` in `src/collectors/claude-code.ts` walks into every
session directory's `subagents/` subfolder to pick these up too; skipping this
silently dropped an entire category of usage (1069 historical files, 207MB,
across all projects before this was added — backfilled by the next `ingest`
run automatically, no `--full` needed since those files had never been seen).

The collector also emits **session events** (`CollectBatch.events` -> `usage.session_events`, `src/pg/events.ts`): a
`compact_boundary` system line is a compaction, a `Skill` tool call is a skill load, and the `isMeta` user line right
after it (`sourceToolUseID` = the call's `tool_use` id, text `Base directory for this skill: ...`) gives its size in
characters. The lines are prefiltered by string before any extra parse; `args` is never read. A call and its size line are
separate events with the same id that merge in the database, so they may land in different polls; a call without a size
line (about 13 %) keeps `size_chars` NULL. Subagent files carry `isSidechain` + `agentId`, so their events belong to
`<sessionId>:<agentId>`. Schema, views and limits: `docs/usage-schema.md` §Session events.

Run `billing-audit` (`make billing-audit`) to verify this end to end: it
groups the claude-code `records` by session, lists every distinct model and billing value
seen in that session (more than one distinct `billing` per session should
never happen — flagged as `MULTI-BILLING`), and cross-checks the stored
`billing` against a live re-read of the hook log, flagging
`MISMATCH` when they disagree (only meaningful while the log is still inside
its 3-day retention window; it reads the live log, not the `usage.session_env` table).

### Claude Code environments

A Claude Code environment is a `CLAUDE_CONFIG_DIR` its own launcher starts: the Big Step workbench's (`~/.claude-import-dashboard`,
`make claude` in epos-import-dashboard-athena). Its settings are project-only, so no global hook runs there: no `session_env`
line and no `USAGE_LANE`. The collector reads its `projects/**/*.jsonl`, subagent files included, as one more root of the
`claude-code` source. Every record from it takes the environment's lane (`booking-import-workbench`), billing by the usual rule
(`max` unless the model is IU-only), and the account whose login the config dir holds: its `.claude.json`
`oauthAccount.accountUuid` matched against each registry account's login file. No match leaves the writer's default `iu`.
The registry is `src/claude-environments.ts`; a new environment is one entry there and one lane in `src/lane.ts`
(the lane is also in the `usage.records` / `usage.sessions` CHECK, so it needs a migration).

### MacBook (iumac) mirror

The `claude-code` collector walks two roots, not one: this machine's own
`~/.claude/projects`, and a local rsync mirror of the owner's MacBook
(`~/.claude/projects` + `~/.claude/logs` over the `iumac` ssh alias). It's
still a single collector and a single `source = "claude-code"` — a second
collector sharing that name would collide on its `usage.collector_state` cursor row,
and the cursor is a `Record<absolutePath, offset>` anyway, so mirrored files
are simply new keys in the same map. Rows are told apart by the `machine`
column instead (see "Machine attribution" below); every other report
(`billing-audit`, `sourceStatus`, `stats`) keeps working unchanged.

Everything host-specific lives in `src/remote.ts`:

- **Mirror location**: `${USAGE_REMOTE_DIR:-~/.local/share/usage-tracker/remote}/iumac/{projects,logs,codex-sessions,usage-jsonl}/`,
  refreshed by four `rsync -a --delete` runs (`--include=*.jsonl` /
  `--exclude=*`, so each leg only ever pulls jsonl — the `usage-jsonl` leg's
  remote directory also holds a stale, decommissioned `usage.db` (+ WAL/SHM)
  that filter keeps off this machine) at the top of every `collect()`.
- **Env vars**: `USAGE_IUMAC_HOST` (default `iumac`), `USAGE_IUMAC_MACHINE`
  (override the machine label instead of probing for it), `USAGE_REMOTE_DIR`
  (override the mirror root), `USAGE_IUMAC_DISABLE=1` (hard off switch — no
  ssh/rsync call at all).
- **Machine attribution**: mirrored rows get an explicit `machine` (see
  `UsageRecord.machine` in `types.ts`), resolved once per run with precedence
  `USAGE_IUMAC_MACHINE` env > a label cached at `<mirror>/machine` from a
  previous probe > a fresh `system_profiler`-over-ssh probe (cached to disk on
  success) > the literal `"iumac"` if the probe fails. Local rows leave
  `machine` unset so the writer stamps the local host as usual.
- **Graceful degradation**: a dead or asleep MacBook never blocks or errors
  the collector. `syncIumac()` never throws; a failed sync is logged as a
  warning and the run still ingests whatever the local root has. The run is
  only reported `skipped` (with the sync failure as its note) when *neither*
  root produced a single record — if local records came in, the run is `ok`
  and the failure only reaches the log.
- **Trust boundary**: a mirrored row's transcript fields and `machine` label
  were produced on iumac and reached the database over ssh/rsync into a mirror
  this tracker treats as trusted input. Accepted as part of consolidating both
  machines' usage into one view, not treated as a problem.
- **Historical billing caveat**: `classifyBilling()` (see above) now scans the
  mirrored `<mirror>/logs` alongside the local hook log, so
  going-forward MacBook sessions classify correctly. A first backfill will
  still classify most of the MacBook's *historical* sessions as `max` by
  default — `hooks/notify.ts` prunes `session_env` lines after 3 days, so
  those lines are already gone on the source machine by the time the mirror
  first pulls its history. This is a known, accepted limitation, not a bug.

`make ingest-iumac` force-refreshes the mirror and runs the `claude-code`
collector on its own (`ingest --source claude-code`) — useful to check the
mirror without waiting for the next full ingest.

### Codex CLI (`codex`)

The OpenAI Codex CLI, launched by dotfiles' `cx` / `cxa` against the IU unified
endpoint. It writes an append-only rollout JSONL per session under
`~/.codex/sessions/YYYY/MM/DD/`; three line types matter:

| Line | Carries |
|-|-|
| `session_meta` | `session_id`, `cwd` — once, first line |
| `turn_context` | the `model` for that turn |
| `token_usage_record` | `response_id` + the usage delta |

Two traps this collector exists to avoid.

**Cumulative totals sit beside the delta.** Each `token_usage_record` carries
`usage` (this response), `turn_token_usage` and `thread_token_usage` (running
totals). Only `usage` is read — summing a cumulative block multiplies the bill
by the turn count.

**OpenAI nests where Anthropic adds.** `cached_input_tokens` and
`cache_write_input_tokens` are subsets *of* `input_tokens`, and
`reasoning_output_tokens` a subset of `output_tokens`. This table's contract is
additive (`usage.compute_cost` bills input + output + cacheRead + cacheWrite +
reasoning), so the collector subtracts them back out. The five fields then sum
to the vendor's own `total_tokens`, which is the invariant the tests pin.

The model lives on `turn_context`, which can sit before the byte offset a later
run resumes from, so it is carried in the cursor alongside the offset rather
than re-read — otherwise every resumed session would report a null model and
price at nothing.

The sqlite files beside `sessions/` (`state_*`, `thread_history_*`, `logs_*`)
are deliberately not read: `thread_turns` holds no token counts.

Like `claude-code`, this is one collector walking two roots: this machine's own
`~/.codex/sessions`, and a local rsync mirror of the MacBook's (a third
`syncIumac()` leg in `remote.ts`, alongside the existing projects/logs legs —
see "MacBook (iumac) mirror" above). Mirrored rows carry the MacBook's
`machine` label the same way claude-code's do. A failed codex-mirror sync never
blocks local ingest and never flips claude-code's own `ok`/`note` (it has its
own `SyncResult.codexOk` flag, logged on failure but otherwise silent) — the
codex-sessions leg is unrelated to claude-code's transcripts or billing
classification, so folding its failure into that collector's report would
misattribute it.

The price catalog expresses OpenAI's long-context surcharge as a tier (`above_tokens`: 2x input, 1.5x output once a
single prompt's input + cacheRead + cacheWrite passes 272k, on the `gpt-5.6-*` and `gpt-6-astra` models).
`usage.compute_cost` only applies tiers for `grain = 'message'`, though:
the threshold is a per-request concept, but hermes/feuer (and opencode's
legacy session-grain fallback, see below) are session-grain, meaning their
token counts are lifetime sums across every turn in the session, not one
prompt. Applying the surcharge there would price a long-running session as if
it were one giant oversized request and badly overcharge it (a real case: 346
hermes rows overcharged by $16.48, 41% of that model's recorded spend, before
this gate existed). Codex and opencode's default message-grain read are both
grain `'message'`, so their rows correctly get the surcharge when a single
request earns it.

### OpenCode (`opencode`)

Removed 2026-09-04, re-added 2026-09-23 (v1.18.30) — re-verified against the
live schema the same day. `session` still carries the same mutable
per-session totals this collector originally read (the legacy shape below),
but `message` (one row per turn, `data` a JSON blob keyed by `role`) now
carries per-assistant-message tokens/cost too, with its own `modelID`/
`providerID`/`path.cwd`/`time.created`/`time.completed` — strictly finer than
session grain, since a session's cwd or model can change mid-run and session
grain collapses that to one value. Message grain is preferred whenever the
table exists; `sourceId` is the message id, `project` prefers the message's
own `path.cwd` and falls back to the joined session's `directory`. `part` is
never read — token/cost data already lives on the assistant `message` row.

Falls back to the original session-grain read (`sourceId` = session id,
`grain: 'session'`) when `message` doesn't exist (an older OpenCode build),
so the collector degrades gracefully instead of going dark. Both queries
re-read their table whole and reconcile by upsert, tolerant of a message row
updating in place mid-stream. The store is large (GBs), so an unchanged one is
skipped: the cursor is JSON (`{ v: 1, files: { db, wal }, fullAt, maxTs }`,
each file `[size, mtimeMs]` or null, taken before the read), and a run with
`full` unset, both stat pairs equal and `fullAt` under an hour old returns no
records and no note (a note with no records is stored as `skipped`, which argo
reports as failed; the run reads `opencode ok +0 new / 0 seen`). A whole read
happens at least hourly, so a `session_env` line that arrives late still reaches
its rows within the hour. An old digits-only or garbage cursor is no state and
reads. The `unreadable` note hands the cursor back unchanged.

`subTool` is `getSessionLane(session_id) || "interactive"`: an agent-gateway
dispatch writes a `session_env` line keyed by the `ses_…` id with its lane; no
line means a manual `oc` run or an opencode wave pane, both interactive TUIs.
The fallback must be a string, not null — the table is re-read whole (at least hourly),
so a null would make the upsert erase an agent-gateway lane once its log line is
pruned and not yet in `usage.session_env` (only rows since 2026-10-06 still
carry agent-gateway lanes).

### Astra one-shot calls (`astra`)

`astra` (dotfiles' `astra.sh`) is a one-shot OpenAI Responses call —
`gpt-6-astra`, `reasoning.mode=pro`, effort `xhigh` — the highest per-call cost
in the estate. It isn't a Codex session (no rollout JSONL) and doesn't go
through a gateway's IU transport either, so nothing else here ever sees it.
`astra.sh` appends one JSON object per call to
`~/.local/share/usage-tracker/astra.jsonl`
(`{ ts, request_id, model, input_tokens, output_tokens, reasoning_tokens,
cached_tokens, effort, mode, outcome, duration_ms }`); the collector's
byte-offset jsonl read started as a single-file
walker, grain `'message'`, `subTool` set to `mode`.

Same Responses-shaped usage object codex.ts already handles: `input_tokens` is
treated as inclusive of `cached_tokens` and the cached amount subtracted back
out (consistent with codex's `cached_input_tokens` handling). Unlike codex,
`reasoning_tokens` is **not** treated as nested inside `output_tokens` — the
logged shape has `reasoning_tokens` exceed `output_tokens` in practice, which
is only possible if the two are already additive in astra.sh's own log format,
unlike a raw vendor payload.

Like `claude-code` and `codex`, this is one collector walking two roots: this
machine's own `~/.local/share/usage-tracker`, and a local rsync mirror of the
MacBook's (the fourth `syncIumac()` leg in `remote.ts` — see "MacBook (iumac)
mirror" above). The cursor is the same per-absolute-path offset map
`codex.ts`/`claude-code.ts` use, not the single-file `{"offset": N}` it
started as; a persisted cursor still in that old shape is migrated in place
(that N becomes the local file's starting offset) rather than dropped, so an
upgrade doesn't force a full re-read. Both roots are walked and filtered to
the `astra.jsonl` basename, since the mirror directory also carries other
one-shot jsonl logs this collector must not
swallow. Mirror rows carry the MacBook's `machine` label the same way
claude-code's/codex's do; a failed usage-jsonl-mirror sync never blocks local
ingest and never flips claude-code's own `ok`/`note` (its own
`SyncResult.usageJsonlOk` flag, logged on failure but otherwise silent).

### email-gateway model calls (`email-gateway`)

email-gateway (VPS) no longer reports to Argo, so its model calls exist only as OTel spans in the VPS ClickStack
(`src/telemetry/llm-call.ts` in email-gateway: span `llm.<lane>`, lane `classify|enrich|draft-reply|thread-summary|jev`;
attributes `llm.model`, `llm.input_tokens` (uncached input), `llm.output_tokens`, `llm.cache_read_tokens`, `outcome`
`ok|error`). The collector reads them from `default.otel_traces` (`ServiceName = 'email-gateway'`, `SpanName LIKE 'llm.%'`)
with the otel skill's transport: keyless `ssh vps "docker exec -i clickstack clickhouse-client --format=JSONEachRow"`, the
SQL on stdin, `BatchMode` and a 90 s hang guard. Nothing changes in email-gateway and nothing is exposed on the network.
The query is injectable (`EmailGatewayQuery`, like athena's); `EMAIL_GATEWAY_SSH` / `EMAIL_GATEWAY_SSH_HOST` override the
binary and host (tests use a fake `ssh`).

The VPS being unreachable (ssh exit 255 with a connect-level failure: timeout, no route, refused) or its ClickStack container
being recreated or booting (docker "container … is not running" / "No such container", exit 1; clickhouse-client connection
refused, exit 210) is a skipped run, not an error: the cursor keeps its watermark and gains `downSince`, the note says `vps unreachable since …`, `ingest` exits 0. The
read is idempotent, so a missed poll costs nothing. After 6 h (`UNREACHABLE_LIMIT_MS`) of continuous failure it throws again
and the run fails, because this source has no row-age check. Auth, host-key and name-resolution failures never take that path.

One span is one record: `source_id` = `<TraceId>:<SpanId>`, grain `message`, `subTool` = `llm:<lane>`, `model` = `llm.model`,
`durationMs` from the span's `Duration`, `outcome` from the `outcome` attribute or an `Error` status, workspace `private`.
Tokens pass through as recorded; there is no cache write. Spans carry no prompt or output text and none is selected.
Billing, key, lane and cost are the writer's: the source falls through `classifyBilling` to IU, so the rows are
`billing='api_key'`, `api_key='personal'` (the gateway uses the shared `common/anthropic` key), lane `other` with
`lane_detail.raw = 'llm:<lane>'`. `pplx-decider-v1-27b` has no catalog key and is priced by the
migration 0027 override (`cost_source='override'`); a model no price covers is NULL / `cost_source='none'`.

The cursor is JSON `{"newest": ISO, "polledAt": ISO}` (newest span time seen, start of the last good read) plus
`downSince` while the VPS is unreachable; each read starts one day behind `newest` (upserts are idempotent on `source_id`).
The VPS is asked at most hourly: a run within an hour of `polledAt` stores `ok` with the cursor unchanged and only its
span says `skipped`. It reads anyway after a run that did not end `ok`, while `downSince` is set, and on `--full` or
`--source email-gateway`. Every read starts no earlier than `HISTORY_FLOOR_MS` (2026-10-24 10:00Z, `--full` included): Argo's backfilled
rows (105, ids are Argo's own) end with the calls of 2026-10-24 09:45, which are also spans, and reading them again would
count those calls twice (it did for two rows, deleted 2026-10-30). A span dated in the future is dropped and cannot move the cursor. A failed read other than the skipped-poll cases above (a query error, auth, host key, name resolution) throws, so the run
records an `error` for this collector and carries on; an empty result is zero records with no note. `staleAfterHours` is `null`: the gateway makes a
few model calls a month, so any row-age limit would fail `health` on a healthy source or be too loose to mean anything. Silence
is still loud, because a failed read is a collector `error` on every run and `ingest` exits 1 on an error.

### IU portal cost (`iu-portal`, not a `records` source)

IU's own cost report is the only number that counts against the employee cap. The
self-service portal answers it per key: `GET https://ue-self-service.app.iu-it.org/api/checkCosts`
with the key itself as `Authorization: Bearer` (no SSO, no browser). Query: `from`, `to`
(`YYYY-MM-DD`, inclusive) and `granularity` (`day|week|month|none`), each at most once, nothing
else (400); the default is the last 30 days, today included, daily. A bad key is 401.
The daily fetch asks from 30 days before today to today (31 days, the series `latest.json` publishes).
`tools/iu-portal/api.ts` (`fetchReport`) does the request, `parse.ts` (`toDocument`) the
assembly; the mini's `collectPortal` (`src/collectors/iu-portal.ts`) calls them with the key
from `secrets-run` (never written).

- **Response.** `cost_centers[].periods[].clients[].models[]` with `model_name` and `cost`;
  every model the key may call is listed, most at 0. One row per `model_name` (summed over
  centers and clients), non-zero cells only, `row` = index in label order. A report whose model
  costs miss `total_cost` by more than a cent per period is rejected. Monthly periods are
  `MMYYYY`. Costs are rounded to cents per model and day, so the daily sum runs below the
  `granularity=none` total (about $0.80 on a $33 month): sub-cent models vanish per day.
- **Storage.** `usage.iu_portal_cost(iu_key, day, label, row)`: the daily report replaces its whole
  window in one transaction (a vanished cell is deleted, today's value grows). Labels are the API's
  model ids since 2026-11-26 (the old scrape stored display names like `Claude Haiku 5 5 Eu`; both
  match). `model` is our normalized `records.model` when the label's alphanumerics match an IU-billed
  (`billing = 'api_key'`) model id; NULL = spend we do not track. `usage.iu_portal_total(iu_key, month)`
  is the monthly report (this month and the two whole months before it), reconciliation only.
- **Cadence.** One fetch per hour per key inside `ingest` (state JSON in `usage.collector_state`
  under `iu-portal` / `iu-portal:<key>`). Unreachable portal (code 255): retried next run, ends the
  pass. Rejected key (code 3): logged with the secret ref, backed off 4 h, the next key still runs.
  Anything else: backed off 1 h. None fails the other collectors, and a Postgres error in the portal
  pass is logged, never fatal to the run. `health` goes stale after 48 h without a successful fetch
  (the later of the state's last success and the newest `fetched_at` in the portal tables).
- **`latest.json`.** Every successful personal fetch writes `~/.local/share/iu-portal/latest.json` on the
  mini (schema 1: rolling30, can-spend-today, 31 daily values, top 10 models, next-7 drop-off,
  `tools/iu-portal/latest.ts`), atomically, dir created; agent-gateway's OCR gate reads it. Tinycast on
  the MacBook reads its own copy: after the personal fetch the collector runs the gated literal
  `ssh iumac 'cd ~/.local/share/iu-portal/tool && bun scrape.ts daily monthly'` (dotfiles
  `scripts/iumac-gate.sh`) with the key on stdin, and `scrape.ts` there fetches the same API and writes
  the file. Best effort: an asleep MacBook is silent, any other failure a warning. The MacBook's copy of
  `tools/iu-portal` is installed by `make iu-portal-setup` on the mini: it raises a dialog on the MacBook whose
  command rsyncs the tool from the mini (the gate refuses pushes, and the MacBook has no checkout). `IU_PORTAL_ROOT` overrides the directory (tests). A failed fetch leaves
  either file untouched, so a consumer judges freshness by `fetched_at`.

### Admin API cost (`credit` pass, `platform_cost`, not a `records` source)

`src/credit/` asks each Claude Console org for its own bill: `GET https://api.anthropic.com/v1/organizations/analytics/cost`
(beta header `anthropic-beta: analytics-usage-cost-2026-08-24`, `anthropic-version: 2023-06-01`, `time_bucket_width=1d`,
`group_by[]=api_key_id&group_by[]=model`, `limit=1000`, `has_more` / `next_page` paging). Request shapes: agent-workflows
`docs/spikes/gateway/admin-api.md`. The admin key is resolved per org through `secrets-run read` (20 s timeout, never `op`); a missing
ref, a failed read or a value starting `REPLACE` skips that org with one log line naming the account, never the value. The key goes in
`x-api-key` only; errors carry the HTTP status, never the key or the body.

- **Unit.** `cost.amount` is **cents**, a decimal string with 6 decimals, at list price before credits. Amounts are summed per
  (day, model, key) as exact decimals and divided by 100 in SQL (`numeric`), no float.
- **Window.** From the earlier of the previous cycle's start and today - 35 days (`--days N` changes the 35), never before 2026-01-01,
  to the end of today, split into requests of at most 31 days. The whole window is re-read every pass and upserted (values are revised until
  about 7 days after month end). Rows are written per org in one transaction after all requests succeeded; a failing org (4xx, timeout,
  bad shape) is logged and skipped without touching the others.
  A refused key (401 / 403) and an account registry that exists but cannot be read also count as errors of the pass, so
  `health` turns red; a timeout or a 5xx stays a quiet skip.
- **Lag.** `data_refreshed_at` is the provider's snapshot, minutes to hours (docs: typically 4 h, up to 24 h) behind now, and is stamped
  on each row. A cycle reconciles only when that snapshot is past its end (`docs/usage-schema.md` §Credit pass).
- **Missing key / `me2`.** `me2`'s refs hold a placeholder until its Console org exists; it is skipped, and with `cycleDay: null` it gets no cycles either.
- **Cadence.** The Admin API docs ask for at most hourly: `ingest` runs the pass once an hour (last attempt in `usage.collector_state`, key
  `credit`, cursor = attempt time, status/note = outcome); the ticks between skip it. `bun run src/cli.ts credit` always runs, and exits 1 with
  the count when an account failed outright. `ingest` prints one `credit:` line (rows, cycles, failed, or `skipped`) before its run summary line.
- **Deadline and safety.** All requests of one org share a 120 s deadline (30 s per request), so a slow API cannot stall the 900 s ingest; the request
  uses `redirect: "error"` (the key is in a header). A response that is not exactly the documented shape (`has_more` not a boolean,
  `data_refreshed_at` not a string, a row without a usable `starting_at` / `cost.amount` / group) is malformed: the org is skipped and nothing is
  written or deleted, so a truncated page can neither drop rows nor close a cycle at zero.
- Ingest runs the pass last (after the collectors, the quota / picks pass and the portal), isolated: a failure logs and the run still succeeds.
  Not run with `--source` or an injected collector set.

### Iris pin (`pin`, not a `records` source)

`ingest` ends with one PUT of the pin `claude-usage` to Iris (`src/pin.ts`; `pin` on the CLI does the same now, `pin --dry-run`
prints the body). Iris never calls back, so the pin stays current only while `ingest` runs: `staleAfter` is 2700 s (three missed
900 s runs) and Iris then marks the card stale. The board is one `meters` block: a row per account, sorted by id, with the 5-hour and
the weekly window as meters (success under 70 %, warning from 70, danger from 90). A row takes the tone of its fuller window and the
reset time of that window while it lies in the future; the `Frei in` column exists only when some row has a time. An account without a
5-hour window reads `kein 5-Std.-Limit` (`kein Wochenlimit` for the reverse); a reading older than 30 minutes is noted as `vor N min
gemessen`. Then a line chart of the weekly percent over 7 days in 6-hour buckets (last sample of a bucket): `xKind: "time"` with ISO
instants, one series per row in the row's tone, no title. Iris draws a legend for any chart with more than one series, and its spec
has no switch for it. The accounts are those with a `usage.quota_samples` row in the last 24 hours: the sampler only writes
enabled accounts, so a disabled one drops off. No reading at all: nothing is sent and the card goes stale. The base URL and token come
from `secrets-run read` (`op://mini/iris/notify-url`, `op://mini/iris/agent-notify-token`), never `op`. A failure (Iris down, a refused
body, an unresolvable secret) is logged as `pin: ...` and ends the `usage.pass` span `pin` in error; it never fails the ingest and is
not stored in `collector_state`, so `health` does not read it. The pin never pushes a notification.

### Claude quota (`claude-quota`, not a `records` source)

`collectQuota` stores one `usage.quota_samples` row per enabled account from `claude-account usage --json`. The CLI prints `five_hour: null` for a window that is not open, for a plan without a five-hour limit and for an unread figure; the collector stores which one in `five_hour_state` (`open` / `none` / `weekly_only` / `unread`, rule in `docs/usage-schema.md` §Five-hour state). `iu` is on a weekly-only plan (`session_limit: false`): its five-hour figure is null in every row and never has a reset instant, so its state is `weekly_only` permanently, never a gap to fill. Absent `session_limit` or `endpoint` (an older CLI) reads as `unread`, never as `none`.

### Gateway collectors (retired)

The `agent-gateway-opencode`, `agent-gateway-iu`, `agent-gateway-sessions`, `audio-gateway` and
`audio-gateway-vps` collectors retired 2026-10-29 with the gateways (Wave 11); agent-workflows posts its
own usage to Argo (`source='agent-workflows'`). Historical rows stay in the database; no code
deletes, rewrites or reprices them. What still touches that history is below.

The `research-gateway` collector was removed 2026-10-29: research moved to agent-workflows
(`source='agent-workflows'`, which posts its own rows to Argo) and the MCP was deleted. Its source was silent
from 2026-10-28 15:30Z, the VPS instance since 2026-09-25, and every local row is already in Argo
(`docs/reconciliation/2026-10-29-agent-workflows.md`). The
`research-gateway.jsonl` log is no longer read. Its `sonar` rows are still the reason for
`IGNORE_REPORTED_COST` in `src/pg/writer.ts` (vendor cost ignored, token-priced).

Kept because history still runs over it: the `agent-gateway:*` lanes and the
`agent-gateway-sessions.jsonl` attribution log (`claude-code`/`opencode`/`litellm` re-ingest upserts
the lane, so dropping the join would rewrite old rows), the vendor-`reported`
cost guard in `reprice`, and `classifyBilling`'s `agent-gateway-sessions` branch.

### LiteLLM bridge (retired)

The local LiteLLM proxy and its logger were removed on 2026-09-04; the collector
stays so the rows it ingested remain queryable. What follows describes how those
rows were produced.

The litellm source reads a newline-delimited JSON log written by a LiteLLM
`CustomLogger` callback (`dotfiles/config/litellm/usage_logger.py`) — one line
per request. The collector consumes it by byte offset so it never re-reads
history. If the file is absent the collector reports not-present gracefully.

Each line carries `ts_start` / `ts_end` / `duration_ms`, so the bridge's
per-request latency is queryable directly.

### agent-gateway attribution

The bridge logger sees only tokens — it has no way to know which agent-gateway tool
(`check`, `review`, `research`, `implement`, …) caused a given request. To
recover that, agent-gateway's `runSession` appends one record per worker to
`~/.local/share/usage-tracker/agent-gateway-sessions.jsonl` with
`{ tool, project, tsStart, tsEnd, outcome, durationMs, turns }`. The litellm
collector loads this on every run and tags rows whose `ts` falls inside a
window with `subTool` and `project`. When concurrent windows overlap, the
narrowest one wins (best-effort heuristic — small risk of misattribution under
heavy parallel fan-out). Review's three internal phases are tagged separately
as `review:router` / `review:angle` / `review:synthesis`.

`claude-code.ts`'s `stampLane()` uses the same log for the identical reason,
via `getAgentGatewayLane()` in `models.ts`, but only when a session has no
`session_env` line at all: agent-gateway's own `session_env` write (since
`disableAllHooks` skips the real SessionStart hook) has carried `lane`
alongside `base_url` since 2026-09-24, so a going-forward agent-gateway worker
resolves its lane straight from `getSessionLane()` like any other spawner-set
`USAGE_LANE`. This fallback only matters for a pruned or pre-fix line; it is
never used when a line exists but its lane is null, which would otherwise
mislabel a plain manual session that happens to overlap an agent-gateway window in
time. The fallback additionally prefers a window whose `project` matches the
claude-code row's own `cwd` over the narrowest-window heuristic above —
claude-code rows carry a cwd, litellm rows don't.

After the session lane and the window fallback, `stampLane()` falls back to the
transcript's `entrypoint` (on every line, also kept as `raw.entrypoint`):
`cli` → `interactive`, `sdk-cli` → `headless`, `claude-desktop` → `desktop`,
anything else stays null (`entrypointLane()` in `models.ts`). Precedence is
explicit session lane, then the agent-gateway window, then the entrypoint lane. The
window fallback only runs when there is no `session_env` line *and* the
entrypoint is `sdk-cli` or absent: agent-gateway workers are always `claude -p`, so a
`cli` or `claude-desktop` session can never be one. Without that guard, a
days-old terminal session whose line was pruned got a random `agent-gateway:*` lane from
whichever window its rows overlapped, and lost its `wave`/`fleet` lane.

Group by it with `make stats BY=lane`. `records.lane` is the CHECKed vocabulary `laneFor()` (`src/lane.ts`) derives
from the collector's `subTool` at write time; there is no lane backfill step.

### Bridge error rate

Kimi-K2.6 is single-backend (Azure Sweden) and intermittently 5xx/429s, so its
error rate is a property of the *bridge*, not of any one consumer — every source
routed through it (Hermes, agent-gateway, OpenCode, …) sees the same rate. Rather than
attribute it per source, the logger's `async_log_failure_event` writes a
token-less `event: "error"` line whenever a request fails, and the collector
ingests those as `outcome = 'error'` rows. A failed attempt the fallback later
rescues still logs (the rescue is a separate success on `claude-sonnet-4-6-eu`),
which is the correct signal for Kimi availability.

`stats` counts only successful rows (`outcome = 'ok'`) so the error rows never
dilute token/cost totals; the error rate surfaces in `make sources` as `err%`.

### Machine attribution

One shared database holds the usage of several machines, so every row is tagged
at ingest time with the host that produced it (`machine` is an attribute, not part of the key). For almost every collector the label is derived once per *batch* (run) from
`currentMachine()`: `USAGE_MACHINE` if set, else the macOS hardware model +
chip via `system_profiler` (e.g. `Mac mini (M2 Pro)`), falling back to the
hostname. The quota agent runs every minute, so `install-quota-agent.sh` reads the label once and pins it as
`USAGE_MACHINE` in its plist (re-run `make deploy` after a hardware change).

`claude-code` is the one exception: since it spans two hosts in a single run
(this machine + the iumac mirror, see "MacBook (iumac) mirror" above), the
label is set *per record* instead — `UsageRecord.machine` on the record wins
over the batch-derived `currentMachine()` when present (`upsertRecords` in
`src/pg/writer.ts` does `r.machine ?? batchMachine`), so mirrored rows carry the MacBook's
label and local rows still fall through to the batch machine. Group by it with
`make stats BY=machine`.

### Feuer access

Hermes and Feuer both run the hermes-agent runtime, so their `state.db` shares
the same `sessions` schema — including an FTS5 `messages_fts` virtual table.
`bun:sqlite` reads Hermes's DB fine but **fails to open Feuer's**
(`unable to open database file`): Feuer's FTS5 schema isn't constructible by
bun's bundled SQLite. The system `sqlite3` (and the container's `python3`) open
both cleanly.

So the host collector reads **out of process** via the system `sqlite3`
(`-json`, read-only) rather than `bun:sqlite` — one uniform path for both
daemons, robust regardless of the FTS5 schema. Setting `FEUER_CONTAINER=<name>`
switches Feuer to a `python3` read inside that container
(`file:/opt/data/state.db?mode=ro`) instead, for when the host bind-mount isn't
reachable. Either way the whole (small, rotating) `sessions` table is re-read
each run and reconciled by upsert — the source rotates old sessions out, so the
tracker stays the durable accumulator.

