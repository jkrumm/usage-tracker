import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { iumacLogsDir } from './remote.ts'
import type { Billing } from './types.ts'

// claude-code's transcripts don't record which ANTHROPIC_BASE_URL produced a
// message, so `hooks/notify.ts` logs it once per SessionStart to the same
// structured log dir it already writes to. The same log line also carries
// `lane` — whoever spawned the session's `USAGE_LANE` env var, if any — so
// this one scan feeds both billing classification and sub_tool attribution.
// Loaded lazily and cached for the life of the process (ingest is a
// short-lived one-shot run). The log files are pruned after 3 days, but terminal
// panes run for longer — so ingest primes the cache with the stored
// `usage.session_env` lines (useStoredSessionEnvs), merges the live logs on
// top, and persists what changed (pendingSessionEnvs) before the writer runs.
/** Claude Max account id. Unrelated to `billing`: account "iu" is a Max account, billing "iu" is IU-paid API spend. */
export type Account = string

// The same shape the registry (dotfiles claude-accounts.json) and argo's own
// ACCOUNT_PATTERN enforce for an account id.
const ACCOUNT_PATTERN = /^[a-z][a-z0-9-]{0,15}$/

/**
 * The one account mapping: the legacy ids `a`/`b` (log lines and session_env
 * rows written before the rename) map to `iu`/`me`; any other id matching the
 * registry's pattern (including `iu`/`me` themselves) passes through as
 * itself; anything else (non-string, empty, bad charset) is null.
 */
export function parseAccount(value: unknown): Account | null {
  if (value === 'a') return 'iu'
  if (value === 'b') return 'me'
  if (typeof value === 'string' && ACCOUNT_PATTERN.test(value)) return value
  return null
}

interface SessionEnv {
  base_url: string | null
  lane: string | null
  /** Claude Max account id; null on lines older than the account field. */
  account: Account | null
  /** The factory runner's FACTORY_ROLE / FACTORY_SESSION; null on lines older than the fields and on sessions it did not spawn. */
  factory_role: string | null
  factory_session: string | null
  /** The log line's own timestamp (absent on stored rows and on lines without one). */
  seen_at?: Date
}
let sessionEnvs: Map<string, SessionEnv> | null = null
/** The lines already in usage.session_env: the baseline the logs are merged onto. */
let storedEnvs = new Map<string, SessionEnv>()
/** Sessions whose merged line differs from the stored one: what ingest still has to write. */
let changedSessions = new Set<string>()

/**
 * Prime the lookups with the stored session_env lines. Drops the cache so the
 * next lookup merges the logs onto them — still lazy, which matters: the
 * claude-code collector rsyncs the iumac mirror logs at the top of collect(),
 * and the log scan has to happen after that. Without a call the logs are the
 * only source.
 */
export function useStoredSessionEnvs(
  rows: Iterable<{
    session: string
    base_url: string | null
    lane: string | null
    account: string | null
    factory_role?: string | null
    factory_session?: string | null
  }>,
): void {
  storedEnvs = new Map()
  for (const r of rows) {
    storedEnvs.set(r.session, {
      base_url: r.base_url,
      lane: r.lane,
      account: parseAccount(r.account),
      factory_role: r.factory_role ?? null,
      factory_session: r.factory_session ?? null,
    })
  }
  sessionEnvs = null
  changedSessions = new Set()
}

/** A session_env line that is new or changed against the stored table (the log entry is the latest SessionStart). */
export interface SessionEnvChange {
  session: string
  base_url: string | null
  lane: string | null
  account: Account | null
  factory_role: string | null
  factory_session: string | null
  /** The log line's timestamp, so usage.session_env keeps the newest line by the line's time, not the run's. */
  seen_at?: Date
}

/** Lines the logs added or changed since the stored baseline; loads the logs if no lookup did yet. */
export function pendingSessionEnvs(): SessionEnvChange[] {
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  const out: SessionEnvChange[] = []
  for (const session of changedSessions) {
    const env = sessionEnvs.get(session)
    if (env) out.push({ session, ...env })
  }
  return out
}

/** Call after the pending lines are written to usage.session_env; they are then the stored baseline. */
export function markSessionEnvsPersisted(changes: Iterable<{ session: string }>): void {
  for (const c of changes) changedSessions.delete(c.session)
}

/**
 * This machine's own session_env log dir. A function, not a frozen constant,
 * so tests can override it via USAGE_CLAUDE_LOGS_DIR without touching the
 * real ~/.claude/logs — same lazy-env pattern claude-code.ts uses for its
 * local transcripts root.
 */
function localSessionLogDir(): string {
  return process.env.USAGE_CLAUDE_LOGS_DIR?.trim() || join(homedir(), '.claude', 'logs')
}

/**
 * Test-only: clear the module-level session_env cache so a test can control
 * loadSessionEnvs' inputs deterministically. Never called from production
 * code.
 */
export function resetSessionBaseUrlsCacheForTest(): void {
  sessionEnvs = null
  storedEnvs = new Map()
  changedSessions = new Set()
}

// iumac sessions never wrote into this machine's log dir, so a MacBook
// sessionId is absent unless its mirrored logs (synced by remote.ts) are also
// scanned here. Known limitation this doesn't fix: `hooks/notify.ts` prunes
// entries after 3 days, so a first backfill of iumac's *historical* sessions
// will still classify most of them "max" by default — those log lines are
// already gone on the source machine by the time the mirror first syncs them.
// Only going-forward classification is expected to be accurate.
function sessionLogDirs(): string[] {
  const dirs = [localSessionLogDir()]
  const mirror = iumacLogsDir()
  if (existsSync(mirror)) dirs.push(mirror)
  return dirs
}

function loadSessionEnvs(): Map<string, SessionEnv> {
  const logged = loadLoggedSessionEnvs()
  const map = new Map(storedEnvs)
  changedSessions = new Set()
  for (const [session, env] of logged) {
    // A log entry wins over the stored row for the same session: the latest
    // SessionStart is the truth (a resume can change base_url or lane). A line
    // without `account` (a hook that predates the field) must not erase a
    // stored one: carry it forward.
    const stored = storedEnvs.get(session)
    env.account ??= stored?.account ?? null
    // Same for the lane: a resume without USAGE_LANE does not unset the stored one (usage.session_env keeps it too).
    env.lane ??= stored?.lane ?? null
    env.factory_role ??= stored?.factory_role ?? null
    env.factory_session ??= stored?.factory_session ?? null
    map.set(session, env)
    if (
      !stored ||
      stored.base_url !== env.base_url ||
      stored.lane !== env.lane ||
      stored.account !== env.account ||
      stored.factory_role !== env.factory_role ||
      stored.factory_session !== env.factory_session
    ) {
      changedSessions.add(session)
    }
  }
  return map
}

function loadLoggedSessionEnvs(): Map<string, SessionEnv> {
  const map = new Map<string, SessionEnv>()
  for (const dir of sessionLogDirs()) {
    if (!existsSync(dir)) continue
    try {
      // Sorted (daily files are date-named) so "later line" means later in time.
      for (const file of readdirSync(dir).sort()) {
        if (!file.endsWith('.jsonl')) continue
        let text: string
        try {
          text = readFileSync(join(dir, file), 'utf-8')
        } catch {
          continue
        }
        for (const line of text.split('\n')) {
          if (!line) continue
          try {
            const entry = JSON.parse(line) as {
              ts?: string
              event?: string
              data?: {
                session?: string
                base_url?: string | null
                lane?: string | null
                account?: string | null
                factory_role?: string | null
                factory_session?: string | null
              }
            }
            if (entry.event === 'session_env' && entry.data?.session) {
              const seen = typeof entry.ts === 'string' ? new Date(entry.ts) : undefined
              const seenAt = seen && !Number.isNaN(seen.getTime()) ? seen : undefined
              const prev = map.get(entry.data.session)
              // The newest line wins by its timestamp, whichever directory (local, iumac mirror) it came from.
              if (prev?.seen_at && seenAt && seenAt < prev.seen_at) continue
              map.set(entry.data.session, {
                seen_at: seenAt,
                base_url: entry.data.base_url ?? null,
                // A later line that omits the lane or the account keeps the one already seen.
                lane: entry.data.lane ?? prev?.lane ?? null,
                account: parseAccount(entry.data.account) ?? prev?.account ?? null,
                factory_role: entry.data.factory_role ?? prev?.factory_role ?? null,
                factory_session: entry.data.factory_session ?? prev?.factory_session ?? null,
              })
            }
          } catch {
            continue
          }
        }
      }
    } catch {
      // never fail classification on a log-dir read error
    }
  }
  return map
}

export function getSessionBaseUrl(sessionId: string | null | undefined): string | null | undefined {
  if (!sessionId) return undefined
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  return sessionEnvs.get(sessionId)?.base_url
}

/**
 * The lane whoever spawned the session set via `USAGE_LANE` (`agent-gateway:review`,
 * `wave`, `bg`, `warden`, …), joined the same way classifyBilling joins
 * base_url — by sessionId against the session_env log line. `undefined` means
 * no session_env line was found at all (pruned, or older than the hook);
 * `null` means the line exists but no lane was set for that session.
 */
export function getSessionLane(sessionId: string | null | undefined): string | null | undefined {
  if (!sessionId) return undefined
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  return sessionEnvs.get(sessionId)?.lane
}

/** The factory role (`FACTORY_ROLE`) that spawned the session; `undefined`/`null` = no line, or not a factory spawn. */
export function getSessionFactoryRole(
  sessionId: string | null | undefined,
): string | null | undefined {
  if (!sessionId) return undefined
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  return sessionEnvs.get(sessionId)?.factory_role
}

/** The factory's spawn key (`FACTORY_SESSION`) of the session, same lookup as the role. */
export function getSessionFactorySession(
  sessionId: string | null | undefined,
): string | null | undefined {
  if (!sessionId) return undefined
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  return sessionEnvs.get(sessionId)?.factory_session
}

/**
 * The Claude Max account a session ran under, from its session_env line's
 * `account` field. `undefined`/`null` = no line, or a line older than the
 * field; resolveAccount treats both as account "iu".
 */
export function getSessionAccount(
  sessionId: string | null | undefined,
): Account | null | undefined {
  if (!sessionId) return undefined
  if (!sessionEnvs) sessionEnvs = loadSessionEnvs()
  return sessionEnvs.get(sessionId)?.account
}

/**
 * The account dimension, separate from billing: only Max rows are resolved here (IU and
 * every other non-Max row is NULL). `api_credit` rows never reach this function: the inference gateway writes them
 * straight to Postgres with `account` set, and classifyBilling never returns `api_credit`. A Max row takes the `account` its source
 * line carried (agent-gateway session lines), validated and legacy-mapped by
 * parseAccount; a missing/unknown one falls through to the session's logged
 * account (`lookup` by `raw.sessionId`), else "iu" — the IU account is the only
 * one that existed before the field, so every historical line means "iu".
 */
export function resolveAccount(
  record: { billing: Billing; raw?: Record<string, unknown> },
  lookup: (sessionId: string) => Account | null | undefined = getSessionAccount,
): Account | null {
  if (record.billing !== 'max') return null
  const sessionId = record.raw?.sessionId
  return (
    parseAccount(record.raw?.account) ||
    (typeof sessionId === 'string' ? lookup(sessionId) : null) ||
    'iu'
  )
}

/**
 * The lane a session gets from its transcript `entrypoint` when nobody set a
 * `USAGE_LANE`: an interactive CLI, a headless `claude -p` (sdk-cli), or the
 * desktop app. null for a missing or unrecognised entrypoint.
 */
export function entrypointLane(entrypoint: string | null | undefined): string | null {
  if (entrypoint === 'cli') return 'interactive'
  if (entrypoint === 'sdk-cli') return 'headless'
  if (entrypoint === 'claude-desktop') return 'desktop'
  return null
}

// Fallback for the case getSessionLane can never solve. Until 2026-09-24,
// agent-gateway's own writeSessionEnv() (needed because workers run with
// disableAllHooks, so the real SessionStart hook that carries `lane` never
// fires for them) wrote `{ session, base_url, model, backend }` with no `lane`
// field at all, so getSessionLane() resolved the *session id* fine (billing
// classified correctly) but always returned null for the lane, for every
// agent-gateway row. agent-gateway's writeSessionEnv now includes `lane` too, so a
// going-forward agent-gateway session_env line resolves its lane directly and this
// fallback only matters for a session with no session_env line at all
// (pruned, or older than the fix) — stampLane (claude-code.ts) only calls it
// in that case, never when a line exists with a null lane.
//
// agent-gateway independently writes `~/.local/share/usage-tracker/agent-gateway-sessions.jsonl`,
// one record per worker with `{ tool, project, tsStart, tsEnd }` — but keyed by
// agent-gateway's own pre-run UUID, not the transcript session id claude-code
// records, so there's no id to join on. litellm.ts solved the identical problem
// for bridge rows by matching a record's timestamp into a session's
// [tsStart, tsEnd] window instead; this does the same for claude-code rows,
// additionally preferring a window whose `project` matches the row's cwd to
// disambiguate concurrent agent-gateway sessions (litellm rows carry no cwd, so
// litellm.ts can't do this) — ties fall back to the narrowest window.
interface AgentGatewayWindow {
  tool: string
  project: string | null
  tsStartMs: number
  tsEndMs: number
  /** End - start in ms; used to pick the narrowest match when windows overlap. */
  spanMs: number
}
let agentGatewayWindows: AgentGatewayWindow[] | null = null

function agentGatewaySessionsLogPath(): string {
  return (
    process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG?.trim() ||
    join(homedir(), '.local', 'share', 'usage-tracker', 'agent-gateway-sessions.jsonl')
  )
}

/**
 * Test-only: clear the module-level agent-gateway-sessions cache so a test can
 * control loadAgentGatewayWindows' input deterministically. Never called from
 * production code.
 */
export function resetAgentGatewayWindowsCacheForTest(): void {
  agentGatewayWindows = null
}

function loadAgentGatewayWindows(): AgentGatewayWindow[] {
  const path = agentGatewaySessionsLogPath()
  if (!existsSync(path)) return []
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  } catch {
    return []
  }
  const windows: AgentGatewayWindow[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const obj = JSON.parse(line) as {
        tool?: string
        project?: string
        tsStart?: string
        tsEnd?: string
      }
      const tsStartMs = typeof obj.tsStart === 'string' ? Date.parse(obj.tsStart) : NaN
      const tsEndMs = typeof obj.tsEnd === 'string' ? Date.parse(obj.tsEnd) : NaN
      if (!Number.isFinite(tsStartMs) || !Number.isFinite(tsEndMs)) continue
      windows.push({
        tool: typeof obj.tool === 'string' ? obj.tool : 'unknown',
        project: typeof obj.project === 'string' ? obj.project : null,
        tsStartMs,
        tsEndMs,
        spanMs: Math.max(0, tsEndMs - tsStartMs),
      })
    } catch {
      continue
    }
  }
  return windows
}

/**
 * Coarsened the same way agent-gateway's usageLane() would (`agent-gateway:<tool before
 * the first ':'>`) so `review:angle`/`review:synthesis`/… collapse onto one
 * `agent-gateway:review` row, same as a correctly-written USAGE_LANE would have.
 * Returns null when no window contains `ts` — a manual `c`/`ca` session, or a
 * agent-gateway window this log has already rotated past.
 */
export function getAgentGatewayLane(
  ts: string | null | undefined,
  project: string | null | undefined,
): string | null {
  if (!ts) return null
  const rowMs = Date.parse(ts)
  if (!Number.isFinite(rowMs)) return null
  if (!agentGatewayWindows) agentGatewayWindows = loadAgentGatewayWindows()

  let best: AgentGatewayWindow | undefined
  let bestIsProjectMatch = false
  for (const w of agentGatewayWindows) {
    if (rowMs < w.tsStartMs || rowMs > w.tsEndMs) continue
    const isProjectMatch = project != null && w.project === project
    if (
      !best ||
      (isProjectMatch && !bestIsProjectMatch) ||
      (isProjectMatch === bestIsProjectMatch && w.spanMs < best.spanMs)
    ) {
      best = w
      bestIsProjectMatch = isProjectMatch
    }
  }
  return best ? `agent-gateway:${best.tool.split(':')[0]}` : null
}

/**
 * Reduce a source's raw model string to a canonical key used for pricing and
 * grouping. Handles OpenCode's JSON-encoded model, the IU gateway's `-eu` suffix,
 * and provider prefixes like `iu/` or `anthropic/`.
 */
export function normalizeModel(raw: string | null): string | null {
  if (!raw) return null
  let m = raw.trim()

  // OpenCode stores: {"id":"Kimi-K2.6","providerID":"iu"}
  if (m.startsWith('{')) {
    try {
      const parsed = JSON.parse(m) as { id?: string }
      if (parsed.id) m = parsed.id
    } catch {
      // fall through with the raw string
    }
  }

  m = m.toLowerCase()
  if (m.includes('/')) m = m.split('/').pop() ?? m
  // Bedrock / IU gateway namespaces left after the provider path: `openai.gpt-6.1-terra`, `eu.anthropic.claude-haiku-5-5`,
  // and Bedrock's cross-region `global.` in front of any of them (`global.openai.gpt-6-astra`).
  m = m.replace(/^global\./, '')
  m = m.replace(/^(?:openai|(?:(?:eu|us)\.)?anthropic)\./, '')
  // The IU gateway's EU-routed twin — same rate card as its parent. Still
  // live: Hermes fails over to `claude-sonnet-4-6-eu` under throttling.
  m = m.replace(/-eu$/, '')
  // Dated variant → bare alias. Both vendor conventions, since a source may
  // record either the id it requested or the dated id the vendor reports back:
  //   claude-haiku-4-5-20251001  (Anthropic, compact)
  //   gpt-5.6-terra-2026-07-09   (OpenAI, hyphenated)
  // Verified against the IU catalog's 287 ids: this collapses 44 dated variants
  // onto their bare alias and produces no unintended collisions.
  m = m.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '')
  // `deepseek-flash` (no version) is Claude Code's own small/fast-model slot
  // (ANTHROPIC_DEFAULT_HAIKU_MODEL), which agent-gateway's session-runner.ts pins to
  // the literal id "DeepSeek-V4-Flash" for every non-Claude worker route — the
  // gateway then echoes a shorter alias back in the transcript's `message.model`
  // field instead of the requested id. Evidence: 1758+ claude-code rows since
  // 2026-09-12 whose project is an agent-gateway worktree or `hermes`'s own
  // `compression` task (same alias, same gateway); one row's window lines up
  // exactly with a live `review:router` agent-gateway-sessions.jsonl entry whose own
  // `model` field is "DeepSeek-V4-Flash". Without this it silently priced at
  // NULL (no price for the bare alias).
  if (m === 'deepseek-flash') m = 'deepseek-v4-flash'
  return m
}

/**
 * The local LiteLLM proxy's last real request. Until then a claude-code
 * session reaching a non-Anthropic id (DeepSeek, GLM, Kimi, …) or an `-eu`
 * EU-routed Claude id did so *through* the bridge, and the litellm source
 * counted that request per-call — so those transcript rows must stay skipped
 * or a `--full` backfill double-counts them. The proxy itself was deleted
 * 2026-09-04; its log holds one stray row after this date (a probe), nothing
 * a transcript could mirror.
 */
export const LITELLM_BRIDGE_CUTOFF = '2026-07-08T00:00:00Z'

/**
 * True only for the retired-bridge era: a bridge-shaped id (non-`claude-*`, or
 * `-eu`) with a timestamp before LITELLM_BRIDGE_CUTOFF. After the cutoff every
 * id reaches the API directly (the `ca` launcher and agent-gateway's `iu` lane both
 * talk to the IU unified endpoint's native Anthropic route, Max serves the rest)
 * and the transcript is the only record of it, so nothing is skipped.
 */
export function isBridgeRouted(rawModel: string | null, ts: string | null | undefined): boolean {
  if (!ts || ts >= LITELLM_BRIDGE_CUTOFF) return false
  return isIuOnlyModel(rawModel)
}

/**
 * `message.model` of the line Claude Code synthesizes locally when a request
 * fails outright — not a served id, so it says nothing about who pays.
 */
export const SYNTHETIC_MODEL = '<synthetic>'

/**
 * An id the Max subscription can never serve: anything outside `claude-*`, or
 * the IU gateway's `-eu` EU-routed twin (Hermes still fails over to
 * `claude-sonnet-4-6-eu`, which is why normalizeModel keeps stripping it).
 */
function isIuOnlyModel(rawModel: string | null): boolean {
  const r = (rawModel ?? '').toLowerCase()
  return !r.startsWith('claude') || r.endsWith('-eu')
}

/**
 * Decide who actually pays for a record.
 *
 *   "max" — Max subscription (`c` launcher, api.anthropic.com)
 *   "iu"  — the IU unified endpoint, per-token: the `ca` launcher, agent-gateway's
 *           `iu` lane (a `claude -p` session with ANTHROPIC_BASE_URL pointed
 *           at the endpoint's native Anthropic route, any served id), and every
 *           agent daemon.
 *
 * For claude-code the signal is the session's real `ANTHROPIC_BASE_URL`, never
 * the model id: `hooks/notify.ts` logs `{ event: "session_env", session,
 * base_url }` at SessionStart and `getSessionBaseUrl()` joins on `sessionId`.
 * That holds for subagents too — they inherit the parent's base URL, can run a
 * different model (`Explore` on Haiku inside a `ca` session) and share its
 * `sessionId` (no SessionStart of their own). A non-empty base_url is "iu", an
 * empty one "max".
 *
 * The same session_env line also carries `lane` — whoever spawned the session
 * set `USAGE_LANE` — joined via `getSessionLane()` and applied as `sub_tool` by
 * the claude-code collector, not this function. Subagents inherit it exactly
 * like they inherit base_url, sharing the parent's sessionId.
 *
 * When the log line is missing (pruned after 3 days, or the transcript is
 * older than the hook) the id decides the only way it can: Max serves nothing
 * but bare `claude-*` ids, so a non-Anthropic or `-eu` id is "iu" and a bare
 * Claude id defaults to "max" — precision isn't critical here, only not being
 * obviously wrong.
 *
 * `lookupBaseUrl` replaces the log-backed session_env lookup; the Postgres
 * writer (src/pg/writer.ts) passes one over `usage.session_env`.
 *
 * The id check runs first and wins outright: Max can never serve a
 * non-Anthropic id, so a model only IU can serve (DeepSeek/GLM/Gemini/GPT/
 * MiniMax/…, or the `-eu` twin) is always "iu" even when the session_env line
 * reports an empty base_url — a stale/mis-joined line must not mislabel spend
 * that is provably not Max's to bill. The one exception is `<synthetic>`, the
 * zero-token API-error row: it is not a served id at all, so it skips the id
 * rule and follows the session base_url like any other row (default "max").
 */
export function classifyBilling(
  source: string,
  rawModel: string | null,
  sessionId?: string | null,
  backend?: string | null,
  lookupBaseUrl: (
    sessionId: string | null | undefined,
  ) => string | null | undefined = getSessionBaseUrl,
): Billing {
  if (source === 'claude-code') {
    if (rawModel !== SYNTHETIC_MODEL && isIuOnlyModel(rawModel)) return 'iu'
    const baseUrl = lookupBaseUrl(sessionId)
    if (baseUrl !== undefined) return baseUrl ? 'iu' : 'max'
    return 'max'
  }

  // agent-gateway-sessions carries its own backend ("max" | "iu") straight from the
  // session log — agent-gateway dispatches both lanes, so the model id alone can't
  // tell them apart. Older rows written before the field existed fall back to
  // the same id-based heuristic as the no-session_env case above.
  if (source === 'agent-gateway-sessions') {
    if (backend === 'max' || backend === 'iu') return backend
    return isIuOnlyModel(rawModel) ? 'iu' : 'max'
  }

  // hermes / feuer / opencode / agent-gateway-iu all bill per-token against the IU
  // unified endpoint.
  return 'iu'
}
