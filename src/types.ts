import type { SyncResult } from './remote.ts'

// Shared contracts for the usage tracker.
//
// A "usage record" is one billable unit from one source. The grain differs by
// source — Claude Code emits one record per assistant message, the agents emit
// one record per session — but every record normalizes to the same shape so a
// single table and a single set of queries cover all of them.

/** The writer's input vocabulary; `iu` and `anthropic-api` both store as `api_key` (see `StoredBilling`). */
export type Billing = 'max' | 'iu' | 'anthropic-api' | 'api_credit' | 'unknown'
/** The `billing` column of usage.records / usage.sessions (migrations 0002, 0014). */
export type StoredBilling = 'max' | 'api_key' | 'api_credit' | 'unknown'
export type Workspace = 'work' | 'private'
export type Grain = 'message' | 'session'
export type Outcome = 'ok' | 'error'

/**
 * A normalized usage record. Collectors produce these knowing only tokens —
 * model normalization, billing classification and cost are derived centrally
 * at insert time (see db.ts), so a new source never re-implements pricing.
 */
export interface UsageRecord {
  /** Stable source-local id used for dedup (requestId, session id, …). */
  sourceId: string
  grain: Grain
  /** Event time as ISO 8601 UTC. */
  ts: string
  /** Raw model string exactly as the source recorded it (may be JSON). */
  model: string | null
  /** Project / workspace / channel context, source-specific. */
  project: string | null
  /**
   * Optional per-record workspace override. Collectors that are pinned to a
   * single workspace (hermes, feuer, …) declare it on the Collector and let
   * upsertRecords stamp it; per-record path-based classification on the Argo
   * side handles claude-code/litellm where the cwd determines workspace.
   */
  workspace?: Workspace | null
  /**
   * Sub-tool / action that triggered the request, where the source can attribute
   * it — e.g. "check", "review:angle", "implement" for agent-gateway-attributed rows.
   * Null when the source doesn't expose this granularity.
   */
  subTool?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /**
   * Subset of cacheWriteTokens created at the 1-hour TTL (vs. the default
   * 5-minute TTL). Omit/0 means "treat all cache-write as 5m", which preserves
   * current behavior for collectors that can't report the split.
   */
  cacheWrite1hTokens?: number
  reasoningTokens: number
  /**
   * Set only when the record came from another host (e.g. the claude-code
   * collector's iumac mirror); otherwise the local machine is stamped
   * centrally by upsertRecords from currentMachine(). Per-record, not
   * per-collector, because one collector (claude-code) now spans two hosts.
   */
  machine?: string | null
  /** Request/session latency in milliseconds when the source reports it. */
  durationMs?: number | null
  /**
   * Vendor-reported cost that must be stored verbatim instead of being derived
   * from tokens — the retired research-gateway's `sonar` rows (billed per call, not per
   * token) and agent-gateway-iu's gateway `usage.cost` (more accurate than this
   * table's list-price proxy for its Bedrock/Azure-routed models). When set,
   * upsertRecords stores it with `cost_source = "reported"` and reprice
   * never rewrites it; when omitted the row is priced from the token counts as
   * usual. Do not set this for a source whose cost the price tables can
   * compute — opencode and modelpick keep their raw vendor cost in `raw` for
   * inspection only.
   */
  authoritativeCostUsd?: number | null
  /**
   * Request outcome. Defaults to "ok"; sources that observe failures (the
   * LiteLLM bridge) emit zero-token "error" rows so the error rate is queryable.
   */
  outcome?: Outcome
  /** Optional source-specific extras, persisted as JSON for later inspection. */
  raw?: Record<string, unknown>
}

export interface Logger {
  info(msg: string): void
  warn(msg: string): void
  error(msg: string): void
}

export interface CollectContext {
  /** The watermark this collector persisted on its previous run, or null. */
  cursor: string | null
  /** When true, ignore the cursor and re-scan everything. */
  full: boolean
  /**
   * The stored watermark, handed over under `full` too, where `cursor` is null: a collector that saves its cursor in
   * batches builds on it, so a killed full run leaves every watermark it did not reach. Absent when nothing is saved.
   */
  storedCursor?: string | null
  /**
   * Stores a batch (records, events, then its cursor) before it resolves. A collector with a large backlog calls it
   * after a bounded amount of work, drops what it handed over and returns only the rest. Absent for direct callers,
   * which get everything in the result.
   */
  onBatch?: (batch: CollectBatch) => Promise<void>
  log: Logger
  /** True when the run was limited to this source (`ingest --source`): a collector's own poll interval does not apply. */
  requested?: boolean
  /** The outcome the previous run stored for this collector, or null. */
  lastStatus?: 'ok' | 'skipped' | 'error' | null
  /**
   * Shared iumac mirror sync for this ingest pass: runs at most once, on first
   * use. Absent for direct callers, which sync on their own.
   */
  syncIumac?: () => Promise<SyncResult>
}

/**
 * Something that happened inside a session and is not a billable record: a context compaction, a tool call, a Skill tool call. Stored in
 * usage.session_events (docs/usage-schema.md §Session events). One event can arrive as two halves (a skill's call and the
 * line that shows its loaded size, possibly in different polls); halves share `eventId` and the database merges them.
 */
export interface SessionEvent {
  /** Stable source-local id: the boundary line's uuid, the Skill tool_use id, `tool:<tool_use id>` for a tool call. */
  eventId: string
  /** The transcript's session id; with `agentId` the session is the subagent's own (`eventSessionKey`). */
  sessionId: string
  agentId?: string
  kind: 'compaction' | 'skill' | 'tool'
  /** ISO 8601 UTC. */
  ts: string
  /** Skill: the skill's name; tool: the tool's name (set by the call's half only). */
  name?: string
  /** Skill: characters of the injected skill text; tool: characters of the call's result text (the result's half). */
  sizeChars?: number
  /** Compaction: trigger, preTokens, postTokens, durationMs; tool: `{ outcome: 'ok' }` or `{ outcome: 'error', kind }` (the result's half). */
  detail?: Record<string, unknown>
}

/** What a collector hands over at once: the cursor covers these records and events and everything handed over before. */
export interface CollectBatch {
  records: UsageRecord[]
  /** Session events (compactions, skill loads, tool calls); sources without any leave it out. */
  events?: SessionEvent[]
  /** New watermark to persist for the next run. Echo the old one if unused. */
  cursor: string | null
}

/** The last batch of a run (the whole run for a collector that hands over none before). */
export interface CollectResult extends CollectBatch {
  /** Human-readable note surfaced in the ingest summary (e.g. skip reason). */
  note?: string
  /** The source was not polled, its interval has not passed: the run stores `ok`, only its span says `skipped`. */
  throttled?: boolean
}

export interface Collector {
  /** Stable source key — also the value stored in usage_record.source. */
  readonly source: string
  /**
   * Workspace the collector emits when records don't carry one of their own.
   * Set when the daemon is pinned to a workspace (hermes/feuer/opencode);
   * omit when the workspace is per-record and Argo derives it
   * from the cwd (claude-code, litellm).
   */
  readonly workspace?: Workspace | null
  /**
   * Expected cadence: hours of silence after which the newest row's `ts` makes
   * the source stale (`health` / `make verify` go not-ok). `null` = frozen or
   * legacy by design. Required, so a moved store can never go silent again.
   */
  readonly staleAfterHours: number | null
  /** Cheap check: is this source present on this machine at all? */
  available(): boolean
  collect(ctx: CollectContext): Promise<CollectResult>
}
