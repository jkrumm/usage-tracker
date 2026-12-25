import type { SQL } from 'bun'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { SpanStatusCode } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeEnvironmentRoots } from './claude-environments.ts'
import { astraCollector } from './collectors/astra.ts'
import { claudeCodeCollector } from './collectors/claude-code.ts'
import { codexCollector } from './collectors/codex.ts'
import { emailGatewayCollector } from './collectors/email-gateway.ts'
import { loadPlatformAccounts } from './credit/index.ts'
import { passHealth } from './report.ts'
import { backfillEvents, formatRunSummary, formatUnpricedLine, runIngest } from './ingest.ts'
import { resetAgentGatewayWindowsCacheForTest, resetSessionBaseUrlsCacheForTest } from './models.ts'
import { migratedDb } from './pg/fixture.ts'
import { describePg } from './pg/testing.ts'
import type { SyncResult } from './remote.ts'
import { runJob } from './telemetry.ts'
import type { Collector, SessionEvent, UsageRecord } from './types.ts'

process.env.USAGE_MACHINE = 'Test Machine (Override)'

const ENV_KEYS = [
  'USAGE_CLAUDE_PROJECTS_DIR',
  'USAGE_CLAUDE_LOGS_DIR',
  'USAGE_CODEX_SESSIONS_DIR',
  'USAGE_ASTRA_DIR',
  'USAGE_REMOTE_DIR',
  'AGENT_GATEWAY_SESSIONS_USAGE_LOG',
  'HOME',
  'USAGE_CLAUDE_ACCOUNTS',
] as const

const ok: SyncResult = { ok: true, logsOk: true, codexOk: true, usageJsonlOk: true }

const rec = (sourceId: string, over: Partial<UsageRecord> = {}): UsageRecord => ({
  sourceId,
  grain: 'message',
  ts: '2026-10-30T10:00:00.000Z',
  model: 'claude-sonnet-5',
  project: null,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  ...over,
})

/** A collector replaying `records` that persists `cursor`, and remembers the cursor it was handed. */
function fake(
  source: string,
  records: UsageRecord[],
  cursor: string | null,
  seen: Array<string | null> = [],
): Collector {
  return {
    source,
    staleAfterHours: null,
    available: () => true,
    async collect(ctx) {
      seen.push(ctx.cursor)
      return { records, cursor }
    },
  }
}

describePg('runIngest (Postgres)', () => {
  const pg = migratedDb()
  let sql: SQL
  let dir: string
  const saved: Record<string, string | undefined> = {}

  beforeEach(async () => {
    sql = await pg.reset()
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    dir = mkdtempSync(join(tmpdir(), 'usage-tracker-ingest-'))
    mkdirSync(join(dir, 'claude-projects'))
    mkdirSync(join(dir, 'claude-logs'))
    mkdirSync(join(dir, 'codex-sessions'))
    writeFileSync(join(dir, 'astra.jsonl'), '')
    // Both reach outside `dir` otherwise: the environment roots sit under HOME, and credit reads HOME's registry.
    process.env.HOME = dir
    process.env.USAGE_CLAUDE_ACCOUNTS = join(dir, 'no-such-accounts.json')
    process.env.USAGE_CLAUDE_PROJECTS_DIR = join(dir, 'claude-projects')
    process.env.USAGE_CLAUDE_LOGS_DIR = join(dir, 'claude-logs')
    process.env.USAGE_CODEX_SESSIONS_DIR = join(dir, 'codex-sessions')
    process.env.USAGE_ASTRA_DIR = dir
    process.env.USAGE_REMOTE_DIR = join(dir, 'remote')
    process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG = join(dir, 'no-such-sessions.jsonl')
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
    rmSync(dir, { recursive: true, force: true })
  })

  const state = async (source: string) => {
    const [row] = await sql`
      SELECT cs.cursor, cs.last_status, cs.last_note,
             (SELECT count(*) FROM usage.records WHERE source = cs.source)::int AS total,
             cs.last_run_at IS NOT NULL AS ran
      FROM usage.collector_state cs WHERE cs.source = ${source}`
    return row
  }

  test("a run reads neither this host's Claude environments nor its account registry", () => {
    expect(claudeEnvironmentRoots()).toEqual([])
    expect(loadPlatformAccounts()).toEqual([])
  })

  test('the repair pass runs after the collectors at most hourly, and is skipped for a narrowed run', async () => {
    const repair = {
      full: true,
      known: new Set(['only-known-to-repair']),
      evidence: { roots: [], gitRepos: [] },
    }
    const run = (extra = {}) =>
      runIngest(sql, {
        collectors: [
          fake(
            'gateway',
            [rec('r1', { project: 'only-known-to-repair', workspace: 'private' })],
            null,
          ),
        ],
        accounts: false,
        portal: false,
        ...extra,
      })
    expect((await run()).repair).toBeNull()

    const first = await run({ repair })
    expect(first.repair).toMatchObject({ repo: 1 })
    expect((await sql`SELECT repo FROM usage.records WHERE source_id = 'r1'`)[0].repo).toBe(
      'only-known-to-repair',
    )
    expect((await state('repair')).last_note).toContain('repo=1')
    expect((await run({ repair })).repair).toBe('throttled')

    await sql`UPDATE usage.collector_state SET cursor = ${new Date(Date.now() - 3_700_000).toISOString()} WHERE source = 'repair'`
    expect((await run({ repair })).repair).toMatchObject({ repo: 0 })
  })

  test('the window share is rebuilt at most hourly: a skip stores ok, --full rebuilds, a failure retries', async () => {
    const run = (extra = {}) =>
      runIngest(sql, {
        collectors: [fake('gateway', [rec('r1')], null)],
        windowShare: true,
        ...extra,
      })
    const row = async () =>
      (
        await sql`SELECT cursor, last_status, last_note, last_run_at::text AS at
                  FROM usage.collector_state WHERE source = 'window-share'`
      )[0]

    await run()
    const first = await row()
    expect(first.last_status).toBe('ok')

    const telemetry = recordingTelemetry()
    try {
      await run()
      const pass = telemetry.spans.find((s) => s.attributes['usage.pass.name'] === 'window-share')
      expect(pass?.attributes['usage.status']).toBe('skipped')
    } finally {
      telemetry.stop()
    }
    const skipped = await row()
    expect(skipped).toMatchObject({
      cursor: first.cursor,
      last_status: 'ok',
      last_note: first.last_note,
    })
    expect(skipped.at).not.toBe(first.at)

    await run({ full: true })
    const rebuilt = await row()
    expect(rebuilt.cursor).not.toBe(first.cursor)

    // A failed rebuild keeps the fresh cursor; the error status alone makes the next run try again.
    await sql`ALTER MATERIALIZED VIEW usage.session_window_share RENAME TO session_window_share_away`
    await run({ full: true })
    expect(await row()).toMatchObject({ cursor: rebuilt.cursor, last_status: 'error' })
    await sql`ALTER MATERIALIZED VIEW usage.session_window_share_away RENAME TO session_window_share`
    await run()
    const retried = await row()
    expect(retried.last_status).toBe('ok')
    expect(retried.cursor).not.toBe(rebuilt.cursor)
  })

  test('a throttled email-gateway poll stores ok and moves last_run_at; a failure, --full and --source read', async () => {
    let calls = 0
    let failing = false
    const email = emailGatewayCollector(async () => {
      calls++
      if (failing) throw new Error('query failed')
      return []
    })
    const run = (extra = {}) => runIngest(sql, { collectors: [email], ...extra })
    const row = async () =>
      (
        await sql`SELECT cursor, last_status, last_run_at::text AS at
                  FROM usage.collector_state WHERE source = 'email-gateway'`
      )[0]

    await run()
    const first = await row()
    const telemetry = recordingTelemetry()
    try {
      await run()
      const span = telemetry.spans.find((s) => s.name === 'usage.collector')
      expect(span?.attributes['usage.status']).toBe('skipped')
    } finally {
      telemetry.stop()
    }
    expect(calls).toBe(1)
    const skipped = await row()
    expect(skipped).toMatchObject({ cursor: first.cursor, last_status: 'ok' })
    expect(skipped.at).not.toBe(first.at)

    await run({ full: true })
    await run({ only: 'email-gateway' })
    expect(calls).toBe(3)

    failing = true
    await run({ only: 'email-gateway' })
    expect((await row()).last_status).toBe('error')
    failing = false
    await run()
    expect(calls).toBe(5)
    expect((await row()).last_status).toBe('ok')
  })

  test('a throwing repair pass is stored as error without touching the cursor, ingest still returns, and passHealth reports it', async () => {
    const run = (extra = {}) =>
      runIngest(sql, {
        collectors: [fake('gateway', [rec('r1')], null)],
        accounts: false,
        portal: false,
        ...extra,
      })
    const ok = { full: true, known: new Set<string>(), evidence: { roots: [], gitRepos: [] } }
    await run({ repair: ok })
    const before = await state('repair')
    expect(before.last_status).toBe('ok')

    // Make the next repair throw: a `now` without getTime fails inside the pass before it touches the database.
    await sql`UPDATE usage.collector_state SET cursor = ${new Date(Date.now() - 3_700_000).toISOString()} WHERE source = 'repair'`
    const stored = (await state('repair')).cursor
    const summary = await run({ repair: { ...ok, full: false, now: {} as Date } })
    expect(summary.repair).toBeNull()
    expect(summary.results.map((r) => r.status)).toEqual(['ok'])

    const after = await state('repair')
    expect(after.last_status).toBe('error')
    expect(after.last_note).toBeTruthy()
    expect(after.cursor).toBe(stored)

    const problems = await passHealth(sql)
    expect(problems.map((p) => [p.source, p.kind])).toEqual([['repair', 'error']])
  })

  test('a run is one usage.ingest root with a usage.collector span per source, counts and an error status', async () => {
    const boom: Collector = {
      source: 'boom',
      staleAfterHours: null,
      available: () => true,
      async collect() {
        throw new Error('store moved')
      },
    }
    const telemetry = recordingTelemetry()
    try {
      await runJob('ingest', async () => {
        await runIngest(sql, {
          collectors: [fake('fake-a', [rec('a1'), rec('a2')], 'c'), boom],
          repair: true,
          windowShare: true,
          cube: true,
        })
        return 0
      })
      const points = await telemetry.metrics()
      telemetry.stop()

      const root = telemetry.spans.find((s) => s.name === 'usage.ingest')
      expect(root?.parentSpanId).toBeUndefined()
      const collectors = telemetry.spans.filter((s) => s.name === 'usage.collector')
      expect(collectors.map((s) => s.parentSpanId)).toEqual([root?.spanId, root?.spanId])
      const bySource = Object.fromEntries(collectors.map((s) => [s.attributes['usage.source'], s]))
      expect(bySource['fake-a']?.attributes).toMatchObject({
        'usage.records.new': 2,
        'usage.records.seen': 2,
        'usage.status': 'ok',
      })
      expect(bySource['boom']?.status.code).toBe(SpanStatusCode.ERROR)
      expect(bySource['boom']?.attributes).toMatchObject({
        'error.type': 'Error',
        'usage.status': 'error',
      })
      expect(bySource['boom']?.events).toEqual([])

      const passes = telemetry.spans.filter((s) => s.name === 'usage.pass')
      expect(passes.map((s) => s.attributes['usage.pass.name'])).toEqual([
        'repair',
        'window-share',
        'cube',
      ])
      expect((await state('cube')).last_note).toBe('hours=1')
      expect(passes.every((s) => s.parentSpanId === root?.spanId)).toBe(true)

      const runs = points.filter((p) => p.name === 'basalt.job.runs')
      expect(runs.map((p) => [p.attributes, p.value])).toEqual([
        [{ job: 'ingest', outcome: 'ok' }, 1],
      ])
      expect(points.filter((p) => p.name === 'basalt.job.duration')).toHaveLength(1)
    } finally {
      telemetry.stop()
    }
  })

  test('syncs the mirror once per pass, and again on the next pass', async () => {
    let calls = 0
    const opts = {
      collectors: [claudeCodeCollector, codexCollector, astraCollector],
      syncIumac: async () => {
        calls++
        return ok
      },
    }

    const first = await runIngest(sql, opts)
    expect(first.results.map((r) => r.source)).toEqual(['claude-code', 'codex', 'astra'])
    expect(first.results.every((r) => r.status !== 'skipped')).toBe(true)
    expect(calls).toBe(1)

    await runIngest(sql, opts)
    expect(calls).toBe(2)
  })

  test('records land, a second run adds none, the cursor round-trips and the bookkeeping is kept', async () => {
    const seen: Array<string | null> = []
    const collector = fake('fake-a', [rec('a1'), rec('a2')], 'offset-1', seen)

    const first = await runIngest(sql, { collectors: [collector] })
    expect(first.results).toEqual([
      { source: 'fake-a', status: 'ok', processed: 2, newRows: 2, note: undefined },
    ])
    expect(await state('fake-a')).toMatchObject({
      cursor: 'offset-1',
      last_status: 'ok',
      total: 2,
      ran: true,
    })

    const second = await runIngest(sql, { collectors: [collector] })
    expect(second.results[0]).toMatchObject({ status: 'ok', processed: 2, newRows: 0 })
    expect(seen).toEqual([null, 'offset-1'])

    await runIngest(sql, { collectors: [collector], full: true })
    expect(seen.at(-1)).toBeNull()
    expect(Number((await sql`SELECT count(*)::int AS n FROM usage.records`)[0].n)).toBe(2)
  })

  test("a collector's session events are written after its records and merge across runs", async () => {
    const withEvents = (events: SessionEvent[]): Collector => ({
      ...fake('fake-e', [rec('e1')], 'c'),
      async collect() {
        return { records: [rec('e1')], events, cursor: 'c' }
      },
    })
    const call: SessionEvent = {
      eventId: 'toolu_1',
      sessionId: 's1',
      kind: 'skill',
      ts: '2026-10-30T10:00:00.000Z',
      name: 'alpha',
    }
    await runIngest(sql, { collectors: [withEvents([call])] })
    await runIngest(sql, {
      collectors: [
        withEvents([{ ...call, name: undefined, ts: '2026-10-30T10:00:01.000Z', sizeChars: 99 }]),
      ],
    })
    const rows = await sql`SELECT source, event_id, name, size_chars FROM usage.session_events`
    expect(
      rows.map((r: Record<string, unknown>) => [r.source, r.event_id, r.name, r.size_chars]),
    ).toEqual([['fake-e', 'toolu_1', 'alpha', 99]])
  })

  test('backfillEvents writes only events from a full scan: no records, the cursor and state untouched, a repeat writes nothing', async () => {
    const seen: Array<{ cursor: string | null; full: boolean }> = []
    const events: SessionEvent[] = [
      {
        eventId: 'toolu_1',
        sessionId: 's1',
        kind: 'skill',
        ts: '2026-10-30T10:00:00.000Z',
        name: 'alpha',
      },
      {
        eventId: 'toolu_1',
        sessionId: 's1',
        kind: 'skill',
        ts: '2026-10-30T10:00:01.000Z',
        sizeChars: 7,
      },
      { eventId: 'cb-1', sessionId: 's1', kind: 'compaction', ts: '2026-10-30T10:05:00.000Z' },
    ]
    const c: Collector = {
      ...fake('fake-f', [rec('f1')], 'new-cursor'),
      async collect(ctx) {
        seen.push({ cursor: ctx.cursor, full: ctx.full })
        return { records: [rec('f1')], events, cursor: 'new-cursor' }
      },
    }
    await runIngest(sql, { collectors: [fake('fake-f', [], 'kept')] })

    const first = await backfillEvents(sql, c, { syncIumac: async () => ok })
    expect(first).toEqual({ seen: 2, written: 2, byKind: { skill: 1, compaction: 1 } })
    expect(seen).toEqual([{ cursor: null, full: true }])
    expect(
      Number(
        (await sql`SELECT count(*)::int AS n FROM usage.records WHERE source = 'fake-f'`)[0].n,
      ),
    ).toBe(0)
    expect(await state('fake-f')).toMatchObject({ cursor: 'kept' })
    expect((await backfillEvents(sql, c, { syncIumac: async () => ok })).written).toBe(0)
  })

  test('an erroring collector is recorded, keeps its cursor and does not stop the others', async () => {
    const boom: Collector = {
      source: 'boom',
      staleAfterHours: null,
      available: () => true,
      async collect() {
        throw new Error('store moved')
      },
    }
    await runIngest(sql, { collectors: [fake('boom', [rec('b0')], 'kept-cursor')] })

    const summary = await runIngest(sql, { collectors: [boom, fake('fake-b', [rec('b1')], 'c')] })
    expect(summary.results.map((r) => [r.source, r.status])).toEqual([
      ['boom', 'error'],
      ['fake-b', 'ok'],
    ])
    expect(await state('boom')).toMatchObject({
      cursor: 'kept-cursor',
      last_status: 'error',
      last_note: 'store moved',
      total: 1,
    })
    expect(await state('fake-b')).toMatchObject({ last_status: 'ok', total: 1 })
    expect(formatRunSummary(summary)).toMatch(
      /status=error boom=error fake-b=\+1\/1 quota=\+0 picks=\+0 portal=\+0 unpriced=\d+$/,
    )
  })

  test('a state store that fails with the collector does not abort the other collectors or the run summary', async () => {
    const boom: Collector = {
      source: 'boom-db',
      staleAfterHours: null,
      available: () => true,
      async collect() {
        throw new Error('connection terminated')
      },
    }
    // Postgres "dropped" for the bookkeeping of one source only: every write of its collector_state row fails.
    await sql.unsafe(`
      CREATE FUNCTION pg_temp_state_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'state store down'; END $$;
      CREATE TRIGGER state_fail BEFORE INSERT OR UPDATE ON usage.collector_state
        FOR EACH ROW WHEN (NEW.source = 'boom-db') EXECUTE FUNCTION pg_temp_state_fail()`)
    try {
      const summary = await runIngest(sql, {
        collectors: [boom, fake('after-boom', [rec('ab1')], 'c')],
      })
      expect(summary.results.map((r) => [r.source, r.status])).toEqual([
        ['boom-db', 'error'],
        ['after-boom', 'ok'],
      ])
      expect(await state('after-boom')).toMatchObject({ last_status: 'ok', cursor: 'c', total: 1 })
      expect(formatRunSummary(summary)).toMatch(
        /status=error boom-db=error after-boom=\+1\/1 quota=\+0 picks=\+0 portal=\+0 unpriced=\d+$/,
      )
    } finally {
      await sql.unsafe(
        'DROP TRIGGER state_fail ON usage.collector_state; DROP FUNCTION pg_temp_state_fail()',
      )
    }
  })

  test('the portal pass still runs after a collector whose state could not be saved', async () => {
    const boom: Collector = {
      source: 'boom-db',
      staleAfterHours: null,
      available: () => true,
      async collect() {
        throw new Error('connection terminated')
      },
    }
    await sql.unsafe(`
      CREATE FUNCTION pg_temp_state_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'state store down'; END $$;
      CREATE TRIGGER state_fail BEFORE INSERT OR UPDATE ON usage.collector_state
        FOR EACH ROW WHEN (NEW.source = 'boom-db') EXECUTE FUNCTION pg_temp_state_fail()`)
    let fetched = 0
    try {
      await runIngest(sql, {
        collectors: [boom],
        accounts: false,
        portal: true,
        portalFetch: async () => {
          fetched++
          return { code: 1, stdout: '', stderr: 'stub' }
        },
      })
    } finally {
      await sql.unsafe(
        'DROP TRIGGER state_fail ON usage.collector_state; DROP FUNCTION pg_temp_state_fail()',
      )
    }
    expect(fetched).toBeGreaterThan(0)
  })

  test('a note without records is skipped, an unavailable collector never runs', async () => {
    const quiet: Collector = {
      source: 'quiet',
      staleAfterHours: null,
      available: () => true,
      collect: async () => ({ records: [], cursor: null, note: 'nothing to read' }),
    }
    const absent: Collector = { ...fake('absent', [rec('x')], null), available: () => false }
    const summary = await runIngest(sql, { collectors: [quiet, absent] })
    expect(summary.results.map((r) => [r.source, r.status])).toEqual([
      ['quiet', 'skipped'],
      ['absent', 'skipped'],
    ])
    expect(await state('quiet')).toMatchObject({
      last_status: 'skipped',
      last_note: 'nothing to read',
    })
    expect(await state('absent')).toBeUndefined()
    await expect(runIngest(sql, { only: 'nope', collectors: [quiet] })).rejects.toThrow(
      'unknown source "nope"',
    )
  })

  test('the collector workspace is stamped on its rows', async () => {
    await runIngest(sql, {
      collectors: [{ ...fake('ws', [rec('w1', { model: 'kimi-k2.6' })], null), workspace: 'work' }],
    })
    const [row] = await sql`SELECT workspace, billing FROM usage.records WHERE source = 'ws'`
    expect(row).toMatchObject({ workspace: 'work', billing: 'api_key' })
  })

  const transcript = (session: string, requestId: string, model = 'claude-sonnet-5') =>
    `${JSON.stringify({
      type: 'assistant',
      requestId,
      sessionId: session,
      timestamp: new Date().toISOString(),
      cwd: '/Users/jkrumm/SourceRoot/argo',
      entrypoint: 'cli',
      message: { id: `msg-${requestId}`, model, usage: { input_tokens: 10, output_tokens: 5 } },
    })}\n`
  const hookLine = (data: Record<string, unknown>, ts?: string) =>
    `${JSON.stringify({ ts, event: 'session_env', data })}\n`
  const collectors = () => [claudeCodeCollector]
  const opts = () => ({ collectors: collectors(), syncIumac: async () => ok })
  const row = async (requestId: string) => {
    const [r] = await sql`
      SELECT r.billing, r.account, r.api_key, r.lane, s.lane AS session_lane
      FROM usage.records r JOIN usage.sessions s ON s.id = r.session_id
      WHERE r.source = 'claude-code' AND r.source_id = ${requestId}`
    return r
  }

  test("a hook-log line sets billing, account and lane of the session's claude-code records", async () => {
    writeFileSync(
      join(dir, 'claude-logs', '2026-10-30.jsonl'),
      hookLine({ session: 's-wave', base_url: '', lane: 'wave', account: 'me' }) +
        hookLine({ session: 's-ca', base_url: 'https://iu.example', lane: null, account: 'me' }) +
        hookLine({ session: 's-old', base_url: '', lane: null }),
    )
    writeFileSync(
      join(dir, 'claude-projects', 'a.jsonl'),
      transcript('s-wave', 'r1') +
        transcript('s-ca', 'r2') +
        transcript('s-old', 'r3') +
        transcript('s-none', 'r4'),
    )

    await runIngest(sql, opts())

    expect(await row('r1')).toMatchObject({
      billing: 'max',
      account: 'me',
      lane: 'wave_mother',
      session_lane: 'wave_mother',
    })
    expect(await row('r2')).toMatchObject({
      billing: 'api_key',
      account: null,
      api_key: 'personal',
    })
    // no account on the line = the IU account; no line at all = max/iu with the entrypoint lane
    expect(await row('r3')).toMatchObject({ billing: 'max', account: 'iu', lane: 'interactive' })
    expect(await row('r4')).toMatchObject({ billing: 'max', account: 'iu', lane: 'interactive' })
    const stored =
      await sql`SELECT session, base_url, lane, account FROM usage.session_env ORDER BY session`
    expect(
      stored.map((s: Record<string, unknown>) => [s.session, s.base_url, s.lane, s.account]),
    ).toEqual([
      ['s-ca', 'https://iu.example', null, 'me'],
      ['s-old', '', null, null],
      ['s-wave', '', 'wave', 'me'],
    ])
  })

  test('a session keeps its lane, base_url and account after the log file is pruned', async () => {
    const log = join(dir, 'claude-logs', '2026-10-30.jsonl')
    writeFileSync(
      log,
      hookLine({ session: 's-ca', base_url: 'https://iu.example', lane: 'fan', account: 'me2' }),
    )
    writeFileSync(join(dir, 'claude-projects', 'a.jsonl'), transcript('s-ca', 'r1'))
    await runIngest(sql, opts())
    expect(await row('r1')).toMatchObject({ billing: 'api_key', lane: 'fan_worker' })

    rmSync(log)
    resetSessionBaseUrlsCacheForTest()
    writeFileSync(join(dir, 'claude-projects', 'b.jsonl'), transcript('s-ca', 'r2'))
    await runIngest(sql, opts())
    expect(await row('r2')).toMatchObject({
      billing: 'api_key',
      api_key: 'personal',
      lane: 'fan_worker',
    })
  })

  test('a later line without an account keeps the stored account; a changed line replaces lane and base_url', async () => {
    const log = join(dir, 'claude-logs', '2026-10-30.jsonl')
    writeFileSync(log, hookLine({ session: 's', base_url: '', lane: 'wave', account: 'me' }))
    writeFileSync(join(dir, 'claude-projects', 'a.jsonl'), transcript('s', 'r1'))
    await runIngest(sql, opts())

    writeFileSync(log, hookLine({ session: 's', base_url: '', lane: 'bg' }))
    resetSessionBaseUrlsCacheForTest()
    writeFileSync(join(dir, 'claude-projects', 'b.jsonl'), transcript('s', 'r2'))
    await runIngest(sql, opts())

    expect(await row('r2')).toMatchObject({ billing: 'max', account: 'me' })
    const [stored] = await sql`SELECT lane, account FROM usage.session_env WHERE session = 's'`
    expect(stored).toMatchObject({ lane: 'bg', account: 'me' })
  })

  test("a stored line carries the log line's own time, and an older line replayed later does not replace it", async () => {
    const log = join(dir, 'claude-logs', '2026-10-30.jsonl')
    writeFileSync(
      log,
      hookLine({ session: 's', base_url: '', lane: 'bg' }, '2026-10-30T09:00:00.000Z'),
    )
    writeFileSync(join(dir, 'claude-projects', 'a.jsonl'), transcript('s', 'r1'))
    await runIngest(sql, opts())
    const seen = async () =>
      (await sql`SELECT lane, seen_at FROM usage.session_env WHERE session = 's'`)[0]
    expect(await seen()).toMatchObject({
      lane: 'bg',
      seen_at: new Date('2026-10-30T09:00:00.000Z'),
    })

    // a mirrored log (read after the local one) holds an OLDER line of the same session: the newer line stays
    mkdirSync(join(dir, 'remote', 'iumac', 'logs'), { recursive: true })
    writeFileSync(
      join(dir, 'remote', 'iumac', 'logs', '2026-10-29.jsonl'),
      hookLine({ session: 's', base_url: '', lane: 'wave' }, '2026-10-29T09:00:00.000Z'),
    )
    resetSessionBaseUrlsCacheForTest()
    await runIngest(sql, opts())
    expect(await seen()).toMatchObject({
      lane: 'bg',
      seen_at: new Date('2026-10-30T09:00:00.000Z'),
    })
  })

  test('an unchanged log is not rewritten on the next run', async () => {
    writeFileSync(
      join(dir, 'claude-logs', '2026-10-30.jsonl'),
      hookLine({ session: 's', base_url: '', lane: 'wave', account: 'me' }),
    )
    writeFileSync(join(dir, 'claude-projects', 'a.jsonl'), transcript('s', 'r1'))
    await runIngest(sql, opts())
    const [before] = await sql`SELECT seen_at FROM usage.session_env WHERE session = 's'`
    await runIngest(sql, opts())
    const [after] = await sql`SELECT seen_at FROM usage.session_env WHERE session = 's'`
    expect(new Date(after.seen_at).getTime()).toBe(new Date(before.seen_at).getTime())
  })
})

describe('formatUnpricedLine', () => {
  test('is null without unpriced models', () => {
    expect(formatUnpricedLine([])).toBeNull()
  })

  test('lists every model up to the cap', () => {
    expect(
      formatUnpricedLine([
        { model: 'a', rows: 2 },
        { model: 'b', rows: 1 },
      ]),
    ).toBe('unpriced by model: a=2 b=1')
  })

  test('caps a long list at the heaviest models and counts the rest', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ model: `m${i}`, rows: 400 - i }))
    const line = formatUnpricedLine(many) ?? ''
    expect(line).toContain('m0=400')
    expect(line).toContain('m9=391')
    expect(line).not.toContain('m10=')
    expect(line).toContain('+390 more models')
    expect(line.length).toBeLessThan(300)
  })
})
