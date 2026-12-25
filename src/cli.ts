#!/usr/bin/env bun
import { buildBudget, buildExplain, formatBudget, formatExplain } from './budget.ts'
import { collectQuota, formatQuotaReport } from './collectors/claude-quota.ts'
import { collectors } from './collectors/index.ts'
import { buildPin, putPin } from './pin.ts'
import { DEFAULT_IU_KEY, IU_KEYS, iuKeyDef } from './iu-keys.ts'
import { collectPortal, iuPortalFreshnessAll } from './collectors/iu-portal.ts'
import { runCreditPass } from './credit/index.ts'
import { paceWarnings } from './pace.ts'
import {
  formatCreditLine,
  formatRepairLine,
  formatRunSummary,
  formatUnpricedLine,
  runIngest,
} from './ingest.ts'
import {
  attributionHealth,
  captureHealth,
  formatCaptureHealth,
  formatUnpricedMax,
  unpricedMaxModels,
  formatAttributionHealth,
  formatBillingAudit,
  formatPassHealth,
  formatSources,
  formatStale,
  formatStats,
  GROUP_BY_DIMS,
  passHealth,
  sessionBillingAudit,
  sourceStatus,
  staleSources,
  stats,
  unpricedByModel,
  type GroupBy,
} from './report.ts'
import { connect, poolSizeFor } from './pg/connect.ts'
import { refreshCube } from './pg/cube.ts'
import { formatRepair, repairAttribution } from './pg/repair.ts'
import { knownRepos } from './repo.ts'
import { runPgCommand } from './pg/cli.ts'
import { formatReprice, reprice } from './reprice.ts'
import { loadChanges } from './changes.ts'
import { runJob, startJobTelemetry, stopTelemetry } from './telemetry.ts'
import { formatWeekly, parseIsoWeek, weeklyReport, writeWeekly } from './weekly.ts'
import { formatStored, storeWeekWeights } from './week-weights.ts'
import { formatWindow, WINDOW_BY_DIMS, windowShare, type WindowBy } from './window.ts'
import { fitWeights, formatFit } from './window-fit.ts'

const HELP = `usage-tracker — local token/cost telemetry across AI tools

USAGE
  usage-tracker <command> [options]     A flag the command does not know exits 2 before anything connects

COMMANDS
  ingest                 Run all available collectors incrementally (default)
    --full               Ignore watermarks and re-scan everything
    --source <name>      Only run one collector (claude-code|codex|hermes|feuer|opencode|litellm|astra|athena-teamchat|email-gateway)
  reprice                Re-cost stored rows against the current prices (usage.compute_cost); provider-reported rows are never touched
    --model <name>       Only this records.model
    --dry-run            Report rows and dollars per model that would change, without writing
  quota                  Claude account 5h/7d quota series + picker decisions
    --days <N>           Window in days (default 7)
  quota-sample           Store the current Claude account quota readings only (the 60 s agent); exit 1 when the CLI cannot be read
  pin                    PUT the claude-usage pin (Max windows per account) to Iris now (ingest does it last); exit 1 when it fails
    --dry-run            Print the pin body instead; nothing is read from secrets-run or sent
  budget [--key <id>]    IU cap per key (rolling 30 days): portal cost vs the limit, drop-off, portal vs tracked per day/model
    --explain <model>    Day-by-day portal vs tracked for one model: tokens, implied rate, tracked cost by source
  iu-portal [--key <id>] Fetch the IU portal cost report now, every key unless given (ignores the hourly throttle)
  credit                 Admin API cost into platform_cost + the current and previous credit_cycles (ingest runs it hourly; this always runs)
    --days <N>           Trailing window in days (default 35; never shorter than the previous cycle)
  stats                  Aggregated token + cost report (successful requests only)
    --by <dim>           Group by: source (default) | model | model_class | billing | day | machine | lane | account | iu_key | repo | tool | role | subagent_type | effort
    --since <N>          Only the last N days (a positive whole number)
  window                 Share of the Max accounts' 5h / 7d windows (points of the window), by session, lane, role, ...
    --by <dim>           session (default) | lane | role | subagent_type | issue | repo | account | model (family)
    --fit                Fitted weight per model family instead of shares: points of the window per weighted million tokens,
                         90% bootstrap interval, per plan and window (takes --days, --account, --format; not --by / --top)
    --store              With --fit: store this week's weights behind usage.session_week_share (takes --days, default 56;
                         nothing else; ingest does this weekly)
    --days <N>           Only the last N days (default 7)
    --top <N>            Rows shown (default 20)
    --account <id>       One account's windows only (iu | me | me2)
    --format <f>         plain (default) | json
  report weekly          Where the Max windows went in one ISO week: verdict, shares by lane / role / subagent type / skill,
                         cache ratio and compactions, top sessions, findings with effect tracking (week against the previous)
    --week <YYYY-Www>    ISO week (Monday 00:00 UTC to the next Monday); default the last full week
    --top <N>            Rows per table (default 10)
    --format <f>         md (default) | json
    --out <dir>          Also write <dir>/<week>.md and <week>.json (atomic); the paths go to stderr
  sources                Per-collector status: rows, error rate, last run, last note
  health                 Exit 1 when a source's newest row is older than its expected cadence (ingest also exits 1 then),
                         when a repo of the last 7 days is unknown, when over 10% of its tokens have no repo,
                         or when a model has over 100 unpriced Max records in the last 7 days,
                         or when the credit, repair, window-share, cube or account-picks pass of ingest ended in error
                         (credit, repair, window-share and cube also when they have not run for 3 hours),
                         or when text calls miss their effort or the hourly cube differs from the records;
                         also prints pace: spend warnings, which never change the exit code
  repair                 Recompute repo / workspace / model / issue_id from project_raw, model_raw and the transcripts; mark cutover duplicates
    --dry-run            Run it inside a rolled-back transaction and print the counts and the records and cost per repo before and after
    --full               Every row, not just the last 3 days
  billing-audit          Per-session claude-code billing check vs. the live hook log
    --since <N>          Only the last N days, a positive whole number (default 3, matches log retention)
    --session <id>       Only this session
  pg-migrate             Apply migrations/pg/*.sql to the usage schema (USAGE_PG_URL)
  prices-sync            Daily: write usage.prices rows for aliased models whose catalog price changed
  prices-seed-history    One-off: seed usage.prices from LiteLLM's git history (--since YYYY-MM-DD, default 2026-04-01)
  help                   This message

ENV
  USAGE_PG_URL   Postgres URL (default: role usage on shared, password via secrets-run)
  USAGE_MACHINE  Override the machine label (default: macOS hardware model, e.g. "Mac mini (M2 Pro)")
  HERMES_DB      Override Hermes state.db path
  FEUER_DB       Override Feuer state.db path
  USAGE_IUMAC_HOST     ssh alias for the MacBook mirror (default "iumac")
  USAGE_IUMAC_MACHINE  Override the mirrored MacBook's machine label
  USAGE_REMOTE_DIR     Mirror root (default ~/.local/share/usage-tracker/remote)
  USAGE_CLAUDE_ACCOUNT_BIN  claude-account binary (default ~/.local/bin/claude-account)
  USAGE_ACCOUNT_PICKS  picker log (default ~/.local/share/claude-accounts/picks.jsonl)
  USAGE_CLAUDE_ACCOUNTS  account registry (default ~/SourceRoot/dotfiles/config/claude-accounts.json)
  USAGE_IUMAC_DISABLE  Set to "1" to disable the MacBook mirror entirely
`

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

/** A usage error: printed on one line, exit 2, nothing connected. */
class UsageError extends Error {}

/** Each named flag that is present must carry a value: not the end of the line, not the next flag. */
function needValue(args: string[], names: string[]): void {
  const missing = names.filter((name) => {
    const i = args.indexOf(name)
    if (i < 0) return false
    const next = args[i + 1]
    return next === undefined || next.startsWith('--')
  })
  if (missing.length > 0) throw new UsageError(`${missing.join(', ')} needs a value`)
}

/** A positive whole number from a flag; undefined when the flag is absent. */
function positive(args: string[], name: string): number | undefined {
  if (!args.includes(name)) return undefined
  needValue(args, [name])
  const raw = flag(args, name) ?? ''
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0)
    throw new UsageError(`${name} must be a positive whole number, got "${raw}"`)
  return n
}

// Every command and the flags it knows: `value` flags take the next argument, `bool` flags stand alone. Anything else
// that starts with "-" is refused: an ignored "--dryrun" would write.
const COMMANDS: Record<string, { value?: string[]; bool?: string[] }> = {
  ingest: { value: ['--source'], bool: ['--full'] },
  health: {},
  repair: { bool: ['--dry-run', '--full'] },
  quota: { value: ['--days'] },
  'quota-sample': {},
  pin: { bool: ['--dry-run'] },
  'iu-portal': { value: ['--key'] },
  credit: { value: ['--days'] },
  stats: { value: ['--by', '--since'] },
  sources: {},
  'billing-audit': { value: ['--since', '--session'] },
  budget: { value: ['--key', '--explain'] },
  reprice: { value: ['--model'], bool: ['--dry-run'] },
  window: {
    value: ['--by', '--days', '--top', '--account', '--format'],
    bool: ['--fit', '--store'],
  },
  report: { value: ['--week', '--top', '--format', '--out'] },
  'pg-migrate': {},
  'prices-sync': {},
  'prices-seed-history': { value: ['--since'] },
}

/** Refuses a flag the command does not know; a value flag's argument is not read as a flag. */
function knownFlags(cmd: string, args: string[]): void {
  const { value = [], bool = [] } = COMMANDS[cmd] ?? {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (value.includes(arg)) i++
    else if (arg.startsWith('-') && !bool.includes(arg))
      throw new UsageError(`unknown flag "${arg}" for ${cmd}`)
  }
}

/** Refuses a bad flag before the database is opened; the branches read the same values again. */
function checkUsage(cmd: string, rest: string[]): void {
  needValue(rest, COMMANDS[cmd]?.value ?? [])
  if (cmd === 'stats' || cmd === 'billing-audit') positive(rest, '--since')
  if (cmd === 'ingest') {
    const only = flag(rest, '--source')
    const names = collectors.map((c) => c.source)
    if (only !== undefined && !names.includes(only))
      throw new UsageError(`--source must be one of: ${names.join(' | ')}, got "${only}"`)
  }
  if (cmd === 'budget' || cmd === 'iu-portal') {
    const key = flag(rest, '--key')
    if (key !== undefined && !iuKeyDef(key))
      throw new UsageError(
        `--key must be one of: ${IU_KEYS.map((k) => k.id).join(', ')}, got "${key}"`,
      )
  }
}

async function main(): Promise<number> {
  const [, , cmdArg, ...rest] = process.argv
  const cmd = cmdArg ?? 'ingest'

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(HELP)
    return 0
  }

  if (!Object.hasOwn(COMMANDS, cmd)) {
    process.stderr.write(`unknown command "${cmd}"\n\n${HELP}`)
    return 2
  }
  knownFlags(cmd, rest)

  const pgCode = await runPgCommand(cmd, rest)
  if (pgCode !== null) return pgCode

  checkUsage(cmd, rest)
  if (cmd === 'ingest' || (cmd === 'report' && rest[0] === 'weekly')) startJobTelemetry()
  const sql = connect({ max: poolSizeFor(cmd) })
  try {
    if (cmd === 'ingest') {
      return await runJob('ingest', async () => {
        const summary = await runIngest(sql, {
          full: rest.includes('--full'),
          only: flag(rest, '--source'),
          progress: (line) => process.stdout.write(`${line}\n`),
        })
        const failed = summary.results.some((r) => r.status === 'error')
        // Silent sources fail the run too, so jobrun/jobs-grade (and through it
        // the dev-host heartbeat) sees a moved or dead store.
        const only = flag(rest, '--source')
        // The summary line is written even when Postgres is gone by now: that is a failed run, not a lost one.
        let stale: Awaited<ReturnType<typeof staleSources>> = []
        let staleError = false
        try {
          stale = await staleSources(
            sql,
            only
              ? collectors.filter((c) => c.source === only)
              : [...collectors, ...iuPortalFreshnessAll],
          )
        } catch (err) {
          staleError = true
          process.stderr.write(
            `staleness check failed: ${err instanceof Error ? err.message : String(err)}\n`,
          )
        }
        if (stale.length > 0) process.stderr.write(`${formatStale(stale)}\n`)
        const creditLine = formatCreditLine(summary.credit)
        const repairLine = formatRepairLine(summary.repair)
        process.stdout.write(
          `\ndb: postgres usage schema\n${creditLine ? `${creditLine}\n` : ''}${repairLine ? `${repairLine}\n` : ''}${formatRunSummary(summary)}\n`,
        )
        const unpricedLine = formatUnpricedLine(summary.unpriced)
        if (unpricedLine) process.stdout.write(`${unpricedLine}\n`)
        return failed || staleError || stale.length > 0 ? 1 : 0
      })
    }

    if (cmd === 'quota-sample') {
      const added = await collectQuota(sql)
      if (added === null) {
        process.stderr.write('quota-sample: claude-account could not be read\n')
        return 1
      }
      // Silent when nothing changed: a line a minute would only bury the real ones.
      if (added > 0) process.stdout.write(`quota-sample: +${added}\n`)
      return 0
    }

    if (cmd === 'health') {
      const stale = await staleSources(sql, [...collectors, ...iuPortalFreshnessAll])
      if (stale.length > 0) process.stderr.write(`${formatStale(stale)}\n`)
      else process.stdout.write('health: every source within its expected cadence\n')
      const attribution = await attributionHealth(sql, { known: knownRepos() })
      if (!attribution.ok) process.stderr.write(`${formatAttributionHealth(attribution)}\n`)
      else process.stdout.write('health: attribution within limits\n')
      const unpriced = await unpricedMaxModels(sql)
      if (unpriced.length > 0) process.stderr.write(`${formatUnpricedMax(unpriced)}\n`)
      else process.stdout.write('health: every Max model is priced\n')
      const passes = await passHealth(sql)
      if (passes.length > 0) process.stderr.write(`${formatPassHealth(passes)}\n`)
      else process.stdout.write('health: every pass ran and is ok\n')
      const capture = await captureHealth(sql)
      if (!capture.ok) process.stderr.write(`${formatCaptureHealth(capture)}\n`)
      else
        process.stdout.write('health: every text call has an effort and the hourly cube adds up\n')
      for (const warning of await paceWarnings(sql, { now: Date.now() }))
        process.stderr.write(`${warning}\n`)
      return stale.length > 0 ||
        !attribution.ok ||
        unpriced.length > 0 ||
        passes.length > 0 ||
        !capture.ok
        ? 1
        : 0
    }

    if (cmd === 'repair') {
      const dryRun = rest.includes('--dry-run')
      const done = await repairAttribution(sql, { dryRun, full: rest.includes('--full') })
      if (!dryRun) await refreshCube(sql)
      process.stdout.write(`${formatRepair(done, dryRun)}\n`)
      return 0
    }

    if (cmd === 'quota') {
      const daysRaw = flag(rest, '--days')
      const days = daysRaw === undefined ? 7 : Number(daysRaw)
      if (!Number.isFinite(days) || days <= 0) {
        process.stderr.write(`--days must be a positive number, got "${daysRaw}"\n`)
        return 2
      }
      process.stdout.write(`${await formatQuotaReport(sql, days)}\n`)
      return 0
    }

    if (cmd === 'pin') {
      if (rest.includes('--dry-run')) {
        process.stdout.write(`${JSON.stringify(await buildPin(sql), null, 2)}\n`)
        return 0
      }
      process.stdout.write(`pin: ${await putPin(sql)}\n`)
      return 0
    }

    if (cmd === 'credit') {
      const daysRaw = flag(rest, '--days')
      const days = daysRaw === undefined ? undefined : Number(daysRaw)
      if (days !== undefined && (!Number.isInteger(days) || days <= 0)) {
        process.stderr.write(`--days must be a positive integer, got "${daysRaw}"\n`)
        return 2
      }
      const done = await runCreditPass(sql, { days })
      process.stdout.write(
        `credit: platform_cost +${done.platformCost} rows, credit_cycles ${done.cycles} upserted, ${done.errors} failed\n`,
      )
      if (done.errors > 0) {
        process.stderr.write(`credit: ${done.errors} account(s) failed, see the log above\n`)
        return 1
      }
      return 0
    }

    if (cmd === 'reprice') {
      const result = await reprice(sql, {
        model: flag(rest, '--model'),
        dryRun: rest.includes('--dry-run'),
      })
      if (!rest.includes('--dry-run')) await refreshCube(sql)
      process.stdout.write(`${formatReprice(result)}\n`)
      return 0
    }

    if (cmd === 'budget') {
      const explain = flag(rest, '--explain')
      const keyFlag = flag(rest, '--key')
      if (explain) {
        process.stdout.write(
          `${formatExplain(await buildExplain(sql, explain, Date.now(), keyFlag ?? DEFAULT_IU_KEY), explain)}\n`,
        )
        return 0
      }
      // No --key: every registered key, each against its own cap.
      const keys = keyFlag ? [keyFlag] : IU_KEYS.map((k) => k.id)
      const reports = []
      for (const k of keys) reports.push(formatBudget(await buildBudget(sql, Date.now(), k)))
      process.stdout.write(`${reports.join('\n\n')}\n`)
      return 0
    }

    if (cmd === 'iu-portal') {
      const keyFlag = flag(rest, '--key')
      const def = keyFlag === undefined ? undefined : iuKeyDef(keyFlag)
      const cells = await collectPortal(sql, { force: true, keys: def ? [def] : undefined })
      process.stdout.write(`iu-portal: ${cells} daily cells stored\n`)
      return cells > 0 ? 0 : 1
    }

    if (cmd === 'stats') {
      const byRaw = flag(rest, '--by') ?? 'source'
      const by = (byRaw === 'api_key' ? 'iu_key' : byRaw) as GroupBy
      if (!GROUP_BY_DIMS.includes(by)) {
        process.stderr.write(`--by must be one of: ${GROUP_BY_DIMS.join(' | ')}, got "${byRaw}"\n`)
        return 2
      }
      const rows = await stats(sql, { by, sinceDays: positive(rest, '--since') })
      process.stdout.write(`${formatStats(rows, by)}\n`)
      return 0
    }

    if (cmd === 'window') {
      const by = (flag(rest, '--by') ?? 'session') as WindowBy
      if (!WINDOW_BY_DIMS.includes(by)) {
        process.stderr.write(`--by must be one of: ${WINDOW_BY_DIMS.join(' | ')}, got "${by}"\n`)
        return 2
      }
      const daysRaw = flag(rest, '--days')
      const topRaw = flag(rest, '--top')
      const days = daysRaw === undefined ? 7 : Number(daysRaw)
      const top = topRaw === undefined ? 20 : Number(topRaw)
      if (!Number.isFinite(days) || days <= 0 || !Number.isInteger(top) || top <= 0) {
        process.stderr.write('--days must be a positive number and --top a positive integer\n')
        return 2
      }
      const format = flag(rest, '--format') ?? 'plain'
      if (format !== 'plain' && format !== 'json') {
        process.stderr.write(`--format must be plain or json, got "${format}"\n`)
        return 2
      }
      if (rest.includes('--store')) {
        const other = ['--by', '--top', '--account', '--format'].filter((f) => rest.includes(f))
        if (!rest.includes('--fit') || other.length > 0) {
          process.stderr.write('--store goes with --fit and takes --days only\n')
          return 2
        }
        await collectQuota(sql)
        const stored = await storeWeekWeights(sql, {
          days: daysRaw === undefined ? undefined : days,
        })
        process.stdout.write(`${formatStored(stored)}\n`)
        return 0
      }
      if (rest.includes('--fit')) {
        if (rest.includes('--by') || rest.includes('--top')) {
          process.stderr.write('--fit takes --days, --account and --format, not --by or --top\n')
          return 2
        }
        const to = new Date()
        const rows = await sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', (tx) =>
          fitWeights(tx, {
            from: new Date(to.getTime() - days * 86_400_000),
            to,
            account: flag(rest, '--account'),
          }),
        )
        process.stdout.write(
          `${format === 'json' ? JSON.stringify({ days, account: flag(rest, '--account') ?? null, rows }, null, 2) : formatFit(rows, { days })}\n`,
        )
        return 0
      }
      const report = await windowShare(sql, { by, days, top, account: flag(rest, '--account') })
      process.stdout.write(
        `${format === 'json' ? JSON.stringify(report, null, 2) : formatWindow(report)}\n`,
      )
      return 0
    }

    if (cmd === 'report') {
      if (rest[0] !== 'weekly') {
        process.stderr.write(`report needs a subcommand: weekly, got "${rest[0] ?? ''}"\n`)
        return 2
      }
      const weekRaw = flag(rest, '--week')
      try {
        if (weekRaw !== undefined) parseIsoWeek(weekRaw)
      } catch (err) {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
        return 2
      }
      const topRaw = flag(rest, '--top')
      const top = topRaw === undefined ? 10 : Number(topRaw)
      if (!Number.isInteger(top) || top <= 0) {
        process.stderr.write(`--top must be a positive integer, got "${topRaw}"\n`)
        return 2
      }
      const format = flag(rest, '--format') ?? 'md'
      if (format !== 'md' && format !== 'json') {
        process.stderr.write(`--format must be md or json, got "${format}"\n`)
        return 2
      }
      return await runJob('report-weekly', async () => {
        const report = await weeklyReport(sql, { week: weekRaw, top, changes: loadChanges() })
        const outDir = flag(rest, '--out')
        if (outDir !== undefined)
          for (const path of writeWeekly(outDir, report)) process.stderr.write(`${path}\n`)
        process.stdout.write(
          format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : formatWeekly(report),
        )
        return 0
      })
    }

    if (cmd === 'sources') {
      process.stdout.write(`${formatSources(await sourceStatus(sql))}\n`)
      const unpriced = await unpricedByModel(sql)
      if (unpriced.length > 0) {
        const total = unpriced.reduce((sum, m) => sum + m.rows, 0)
        const breakdown = unpriced.map((m) => `${m.model}=${m.rows}`).join(' ')
        process.stdout.write(`\nunpriced: ${total} rows, cost_source='none' (${breakdown})\n`)
      }
      return 0
    }

    // billing-audit
    const rows = await sessionBillingAudit(sql, {
      sinceDays: positive(rest, '--since') ?? 3,
      sessionId: flag(rest, '--session'),
    })
    process.stdout.write(`${formatBillingAudit(rows)}\n`)
    return 0
  } finally {
    await sql.close()
  }
}

function fatal(err: unknown): number {
  if (err instanceof UsageError) {
    process.stderr.write(`${err.message}\n`)
    return 2
  }
  const message = err instanceof Error ? err.message || err.name : String(err)
  const detail = process.env.DEBUG && err instanceof Error ? (err.stack ?? message) : message
  process.stderr.write(`fatal: ${detail}\n`)
  return 1
}

// The exits flush the telemetry first: process.exit would drop the SDK's buffer. stopTelemetry is bounded and never rejects.
main().then(
  async (code) => {
    await stopTelemetry()
    process.exit(code)
  },
  async (err) => {
    const code = fatal(err)
    await stopTelemetry()
    process.exit(code)
  },
)
