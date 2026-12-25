import type { SQL } from 'bun'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeCodeCollector, setBatchBytesForTest } from './collectors/claude-code.ts'
import { backfillEvents, runIngest, type IngestOptions } from './ingest.ts'
import { resetAgentGatewayWindowsCacheForTest, resetSessionBaseUrlsCacheForTest } from './models.ts'
import { migratedDb } from './pg/fixture.ts'
import { describePg } from './pg/testing.ts'
import type { SyncResult } from './remote.ts'
import type { CollectBatch, Collector, SessionEvent, UsageRecord } from './types.ts'

// A collector that hands over its work in batches: what a killed run keeps, and what the next one still does.

const TS = '2026-10-30T10:00:00.000Z'
const synced: SyncResult = { ok: true, logsOk: true, codexOk: true, usageJsonlOk: true }

const record = (sourceId: string): UsageRecord => ({
  sourceId,
  grain: 'message',
  ts: TS,
  model: 'claude-sonnet-5',
  project: null,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
})

const toolEvent = (id: string): SessionEvent => ({
  eventId: `tool:${id}`,
  sessionId: 's1',
  kind: 'tool',
  ts: TS,
  name: 'Bash',
})

/** A collector that hands over `batches` and returns `last`. */
const batched = (batches: CollectBatch[], last: CollectBatch & { note?: string }): Collector => ({
  source: 'claude-code',
  staleAfterHours: null,
  available: () => true,
  async collect(ctx) {
    for (const batch of batches) await ctx.onBatch?.(batch)
    return last
  },
})

/** The claude-code collector, dying right after its `n`th batch is stored. */
const abortingAfter = (n: number): Collector => ({
  source: claudeCodeCollector.source,
  staleAfterHours: null,
  available: () => true,
  collect(ctx) {
    let stored = 0
    return claudeCodeCollector.collect({
      ...ctx,
      onBatch: async (batch) => {
        await ctx.onBatch?.(batch)
        if (++stored === n) throw new Error('killed')
      },
    })
  },
})

/** A prompt and its reply with one tool call: a record with a duration and a tool event. */
function turn(session: string, request: string, second: number, agentId?: string): string {
  const at = (s: number): string => new Date(Date.parse(TS) + s * 1000).toISOString()
  const base = {
    sessionId: session,
    entrypoint: 'cli',
    cwd: '/tmp/some-project',
    ...(agentId ? { isSidechain: true, agentId, attributionAgent: 'Explore' } : {}),
  }
  const prompt = { ...base, type: 'user', uuid: `u-${request}`, timestamp: at(second) }
  const reply = {
    ...base,
    type: 'assistant',
    uuid: `a-${request}`,
    parentUuid: `u-${request}`,
    requestId: request,
    timestamp: at(second + 7),
    effort: 'high',
    message: {
      id: `msg-${request}`,
      model: 'claude-sonnet-5',
      usage: { input_tokens: 10, output_tokens: 5 },
      content: [{ type: 'tool_use', id: `call-${request}`, name: 'Bash', input: {} }],
    },
  }
  return `${JSON.stringify(prompt)}\n${JSON.stringify(reply)}\n`
}

const ENV_KEYS = [
  'HOME',
  'USAGE_CLAUDE_PROJECTS_DIR',
  'USAGE_CLAUDE_LOGS_DIR',
  'USAGE_REMOTE_DIR',
  'USAGE_IUMAC_MACHINE',
  'USAGE_CLAUDE_ACCOUNTS',
  'AGENT_GATEWAY_SESSIONS_USAGE_LOG',
] as const

describePg('ingest in batches (Postgres)', () => {
  const pg = migratedDb()
  let sql: SQL
  let dir: string
  const saved: Record<string, string | undefined> = {}

  beforeEach(async () => {
    sql = await pg.reset()
    for (const k of ENV_KEYS) saved[k] = process.env[k]
    dir = mkdtempSync(join(tmpdir(), 'usage-tracker-batches-'))
    mkdirSync(join(dir, 'projects'))
    mkdirSync(join(dir, 'logs'))
    process.env.HOME = dir
    process.env.USAGE_CLAUDE_PROJECTS_DIR = join(dir, 'projects')
    process.env.USAGE_CLAUDE_LOGS_DIR = join(dir, 'logs')
    process.env.USAGE_REMOTE_DIR = join(dir, 'remote')
    process.env.USAGE_IUMAC_MACHINE = 'MacBook Pro (Test)'
    process.env.USAGE_CLAUDE_ACCOUNTS = join(dir, 'no-accounts.json')
    process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG = join(dir, 'no-sessions.jsonl')
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
    setBatchBytesForTest(1) // every file is a batch
  })

  afterEach(() => {
    setBatchBytesForTest(null)
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Two sessions with a subagent each, and a third one that spans two files: five transcripts. */
  function writeTranscripts(): string[] {
    const projects = join(dir, 'projects')
    const files: string[] = []
    const add = (path: string, text: string): void => {
      mkdirSync(join(projects, path, '..'), { recursive: true })
      writeFileSync(join(projects, path), text)
      files.push(join(projects, path))
    }
    add('p/s1.jsonl', turn('s1', 'r1', 0) + turn('s1', 'r2', 60))
    add('p/s1/subagents/agent-x.jsonl', turn('s1', 'r3', 20, 'x'))
    add('p/s2.jsonl', turn('s2', 'r4', 0))
    add('p/s3.jsonl', turn('s3', 'r5', 0))
    add('q/s3.jsonl', turn('s3', 'r6', 90))
    return files
  }

  const ingest = (c: Collector, extra: IngestOptions = {}) =>
    runIngest(sql, { collectors: [c], syncIumac: async () => synced, ...extra })

  const offsets = async (): Promise<Record<string, number>> => {
    const [row] = await sql`SELECT cursor FROM usage.collector_state WHERE source = 'claude-code'`
    return JSON.parse(row.cursor)
  }

  /** Every stored row, without what depends on when or in which order it was written. */
  const stored = async () => ({
    records: await sql`
      SELECT to_jsonb(r) - 'id' - 'session_id' - 'ingested_at' AS row, s.source_session_id AS session
      FROM usage.records r LEFT JOIN usage.sessions s ON s.id = r.session_id ORDER BY r.source_id`,
    sessions: await sql`
      SELECT to_jsonb(s) - 'id' - 'parent_session_id' AS row, p.source_session_id AS parent
      FROM usage.sessions s LEFT JOIN usage.sessions p ON p.id = s.parent_session_id ORDER BY s.source_session_id`,
    events: await sql`
      SELECT to_jsonb(e) - 'id' - 'ingested_at' AS row FROM usage.session_events e ORDER BY e.event_id`,
  })

  test('a run that aborts after its second batch: the next run starts behind it and ends at the rows of one whole run', async () => {
    const files = writeTranscripts()
    const [whole] = (await ingest(claudeCodeCollector)).results
    expect(whole).toMatchObject({ status: 'ok', processed: 6, newRows: 6 })
    const expected = await stored()
    const end = await offsets()
    expect(expected.records).toHaveLength(6)
    expect(expected.events).toHaveLength(6)
    expect(Object.keys(end).sort()).toEqual([...files].sort())

    await pg.reset()
    const [aborted] = (await ingest(abortingAfter(2))).results
    expect(aborted).toMatchObject({ status: 'error', note: 'killed' })
    const kept = await offsets()
    expect(Object.keys(kept)).toHaveLength(2)
    for (const [file, offset] of Object.entries(kept)) expect(offset).toBe(end[file] as number)
    expect((await stored()).records).toHaveLength(aborted?.processed ?? -1)

    const [next] = (await ingest(claudeCodeCollector)).results
    expect(next?.processed).toBe(6 - (aborted?.processed ?? 0))
    expect(next?.newRows).toBe(next?.processed)
    expect(await offsets()).toEqual(end)
    expect(await stored()).toEqual(expected)
  })

  test('a --full run that aborts keeps the stored offsets of the files it did not reach', async () => {
    const files = writeTranscripts()
    await ingest(claudeCodeCollector)
    const before = await offsets()
    for (const file of files) appendFileSync(file, turn('s1', `late-${files.indexOf(file)}`, 200))

    await ingest(abortingAfter(2), { full: true })
    const after = await offsets()
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort())
    const moved = files.filter((file) => after[file] !== before[file])
    expect(moved).toHaveLength(2)
    for (const file of moved) expect(after[file]).toBe(Bun.file(file).size)

    const [rerun] = (await ingest(claudeCodeCollector, { full: true })).results
    expect(rerun?.processed).toBe(11)
  })

  test('a batch never carries the offset of a mirror file while the mirror has no logs', async () => {
    const files = writeTranscripts()
    const mirror = join(dir, 'remote', 'iumac', 'projects')
    mkdirSync(mirror, { recursive: true })
    writeFileSync(join(mirror, 'm.jsonl'), turn('m1', 'm-r1', 0))
    const note = 'logs leg failed'
    const [result] = (
      await runIngest(sql, {
        collectors: [claudeCodeCollector],
        syncIumac: async () => ({ ...synced, ok: false, logsOk: false, note }),
      })
    ).results
    expect(result).toMatchObject({ status: 'ok', processed: 7, note })
    expect(Object.keys(await offsets()).sort()).toEqual([...files].sort())
  })

  test('the result counts every batch, and an empty last batch with a note reads as ok', async () => {
    const lines: string[] = []
    const first = { records: [record('r1'), record('r2')], cursor: 'c1' }
    const second = { records: [record('r2'), record('r3')], cursor: 'c2' }
    const last = { records: [], cursor: 'c3', note: 'mirror offline' }
    const summary = await ingest(batched([first, second], last), {
      progress: (line) => lines.push(line),
    })
    expect(summary.results).toEqual([
      { source: 'claude-code', status: 'ok', processed: 4, newRows: 3, note: 'mirror offline' },
    ])
    const [state] = await sql`SELECT cursor, last_status, last_note FROM usage.collector_state`
    expect(state).toEqual({ cursor: 'c3', last_status: 'ok', last_note: 'mirror offline' })
    expect(lines).toEqual([
      'claude-code    start',
      'claude-code    ok       +3 new / 4 seen (mirror offline)',
    ])

    const [idle] = (await ingest(batched([], last))).results
    expect(idle).toMatchObject({ status: 'skipped', processed: 0 })
  })

  test('a batch whose events cannot be stored does not move the cursor', async () => {
    await ingest(batched([], { records: [], cursor: 'before' }))
    const broken = { ...toolEvent('t1'), ts: 'no date' }
    const [result] = (
      await ingest(
        batched([{ records: [record('r1')], events: [broken], cursor: 'after' }], {
          records: [],
          cursor: 'end',
        }),
      )
    ).results
    expect(result).toMatchObject({ status: 'error', processed: 1 })
    const [state] = await sql`SELECT cursor, last_status FROM usage.collector_state`
    expect(state).toEqual({ cursor: 'before', last_status: 'error' })
  })

  test('a pass prints its start and its end, a failed one too', async () => {
    const lines: string[] = []
    const none = { full: true, known: new Set<string>(), evidence: { roots: [], gitRepos: [] } }
    const run = (repair: IngestOptions['repair']) =>
      ingest(batched([], { records: [], cursor: null }), {
        repair,
        progress: (line) => lines.push(line),
      })
    await run(none)
    await sql`DELETE FROM usage.collector_state WHERE source = 'repair'`
    await run({ ...none, full: false, now: {} as Date })
    expect(lines.filter((line) => line.startsWith('repair'))).toEqual([
      'repair         start',
      'repair         done',
      'repair         start',
      'repair         error',
    ])
  })

  test('backfillEvents writes the events of every batch, and no record and no cursor', async () => {
    const c = batched(
      [
        { records: [record('r1')], events: [toolEvent('t1')], cursor: 'c1' },
        { records: [record('r2')], events: [toolEvent('t2')], cursor: 'c2' },
      ],
      { records: [], events: [], cursor: 'c3' },
    )
    expect(await backfillEvents(sql, c)).toEqual({ seen: 2, written: 2, byKind: { tool: 2 } })
    const ids = await sql`SELECT event_id FROM usage.session_events ORDER BY event_id`
    expect(ids.map((r: { event_id: string }) => r.event_id)).toEqual(['tool:t1', 'tool:t2'])
    const [left] = await sql`
      SELECT (SELECT count(*) FROM usage.records)::int AS records, (SELECT count(*) FROM usage.collector_state)::int AS states`
    expect(left).toEqual({ records: 0, states: 0 })
  })
})
