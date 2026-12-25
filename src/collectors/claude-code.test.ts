import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resetSessionBaseUrlsCacheForTest,
  resetAgentGatewayWindowsCacheForTest,
} from '../models.ts'
import { iumacLogsDir, iumacProjectsDir } from '../remote.ts'
import type { Logger } from '../types.ts'
import { claudeCodeCollector, readNewBytes, setSyncOverrideForTest } from './claude-code.ts'

// Integration coverage for the two-root walk: collectRoot() sharing one
// Offsets map across hosts, per-record machine attribution, and the
// note/advanceOffsets behavior around a failed mirror sync — all exercised
// through tmp dirs standing in for the real ~/.claude/projects and the iumac
// mirror. setSyncOverrideForTest lets the failure-path tests force syncIumac's
// outcome without ever spawning ssh or rsync.

const log: Logger = { info() {}, warn() {}, error() {} }

function assistantLine(requestId: string): string {
  return `${JSON.stringify({
    type: 'assistant',
    requestId,
    sessionId: 'session-1',
    timestamp: new Date().toISOString(),
    message: {
      id: `msg-${requestId}`,
      model: 'claude-sonnet-5',
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  })}\n`
}

/** An assistant line of a Claude Code environment's transcript: the cli entrypoint, a session of its own. */
function environmentLine(
  requestId: string,
  model: string,
  extra: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({
    type: 'assistant',
    requestId,
    sessionId: 'session-w',
    timestamp: new Date().toISOString(),
    entrypoint: 'cli',
    message: { id: `msg-${requestId}`, model, usage: { input_tokens: 10, output_tokens: 5 } },
    ...extra,
  })}\n`
}

describe('claude-code two-root collector', () => {
  let localDir: string
  let remoteDir: string
  let localLogsDir: string
  let homeDir: string
  let savedHome: string | undefined

  beforeEach(() => {
    // The Claude Code environments live under the home directory: point it at an empty tmp dir, so the real
    // ~/.claude-import-dashboard and the real account registry are never read.
    savedHome = process.env.HOME
    homeDir = mkdtempSync(join(tmpdir(), 'usage-tracker-home-'))
    process.env.HOME = homeDir
    process.env.USAGE_CLAUDE_ACCOUNTS = join(homeDir, 'no-registry.json')
    localDir = mkdtempSync(join(tmpdir(), 'usage-tracker-local-'))
    remoteDir = mkdtempSync(join(tmpdir(), 'usage-tracker-remote-'))
    localLogsDir = mkdtempSync(join(tmpdir(), 'usage-tracker-logs-'))
    process.env.USAGE_CLAUDE_PROJECTS_DIR = localDir
    process.env.USAGE_REMOTE_DIR = remoteDir
    process.env.USAGE_IUMAC_MACHINE = 'MacBook Pro (Test)'
    // getSessionLane() now runs on every parsed line — point it at an empty
    // tmp dir rather than the real ~/.claude/logs so these tests never read
    // this machine's actual session history.
    process.env.USAGE_CLAUDE_LOGS_DIR = localLogsDir
    // Same reasoning for the agent-gateway-attribution fallback getAgentGatewayLane()
    // now runs on every unattributed line — point it at a path that doesn't
    // exist so these tests never read this machine's real
    // agent-gateway-sessions.jsonl.
    process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG = join(
      localLogsDir,
      'no-such-agent-gateway-sessions.jsonl',
    )
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
  })

  afterEach(() => {
    setSyncOverrideForTest(null)
    delete process.env.USAGE_CLAUDE_PROJECTS_DIR
    delete process.env.USAGE_REMOTE_DIR
    delete process.env.USAGE_IUMAC_MACHINE
    delete process.env.USAGE_CLAUDE_LOGS_DIR
    delete process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    delete process.env.USAGE_CLAUDE_ACCOUNTS
    rmSync(homeDir, { recursive: true, force: true })
    rmSync(localDir, { recursive: true, force: true })
    rmSync(remoteDir, { recursive: true, force: true })
    rmSync(localLogsDir, { recursive: true, force: true })
    resetSessionBaseUrlsCacheForTest()
    resetAgentGatewayWindowsCacheForTest()
  })

  test('a deleted transcript loses its offset, a root that is not walked keeps its own', async () => {
    const kept = join(localDir, 'kept.jsonl')
    const deleted = join(localDir, 'deleted.jsonl')
    writeFileSync(kept, assistantLine('kept-req'))
    writeFileSync(deleted, assistantLine('deleted-req'))
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))
    const first = await claudeCodeCollector.collect({ cursor: null, full: false, log })
    // The mirror has no directory yet, so nothing walks it.
    const unwalked = join(iumacProjectsDir(), 'mirror-session.jsonl')
    const offsets = { ...JSON.parse(first.cursor!), [unwalked]: 42 }
    rmSync(deleted)

    const second = await claudeCodeCollector.collect({
      cursor: JSON.stringify(offsets),
      full: false,
      log,
    })
    expect(Object.keys(JSON.parse(second.cursor!)).sort()).toEqual([kept, unwalked].sort())
  })

  test('offsets for local and mirror files coexist without colliding; mirror carries machine, local leaves it null', async () => {
    const localFile = join(localDir, 'local-session.jsonl')
    writeFileSync(localFile, assistantLine('local-req'))

    const mirrorProjectsDir = iumacProjectsDir()
    mkdirSync(mirrorProjectsDir, { recursive: true })
    const mirrorFile = join(mirrorProjectsDir, 'mirror-session.jsonl')
    writeFileSync(mirrorFile, assistantLine('mirror-req'))

    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const localRecord = result.records.find((r) => r.sourceId === 'local-req')
    const mirrorRecord = result.records.find((r) => r.sourceId === 'mirror-req')
    expect(localRecord?.machine).toBeNull()
    expect(mirrorRecord?.machine).toBe('MacBook Pro (Test)')

    const offsets = JSON.parse(result.cursor ?? '{}') as Record<string, number>
    expect(offsets[localFile]).toBeGreaterThan(0)
    expect(offsets[mirrorFile]).toBeGreaterThan(0)
    expect(offsets[localFile]).not.toBe(offsets[mirrorFile])
  })

  test('a Claude Code environment root: every record takes its lane, subagents included, and the account its login belongs to', async () => {
    // The default account's login is the home .claude.json; the environment's config dir holds that same login.
    const login = JSON.stringify({ oauthAccount: { accountUuid: 'login-iu' } })
    writeFileSync(join(homeDir, '.claude.json'), login)
    const configDir = join(homeDir, '.claude-import-dashboard')
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, '.claude.json'), login)
    const registry = join(homeDir, 'claude-accounts.json')
    writeFileSync(
      registry,
      JSON.stringify({ accounts: { iu: { dir: null }, me: { dir: '~/.claude-me' } } }),
    )
    process.env.USAGE_CLAUDE_ACCOUNTS = registry

    const project = join(configDir, 'projects', '-Users-test-epos-import-dashboard-athena')
    mkdirSync(join(project, 'session-w', 'subagents'), { recursive: true })
    writeFileSync(join(project, 'session-w.jsonl'), environmentLine('wb-main', 'claude-opus-5-5'))
    writeFileSync(
      join(project, 'session-w', 'subagents', 'agent-a1.jsonl'),
      environmentLine('wb-sub', 'claude-haiku-5-5', {
        isSidechain: true,
        agentId: 'a1',
        attributionAgent: 'Explore',
      }),
    )
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const main = result.records.find((r) => r.sourceId === 'wb-main')
    const sub = result.records.find((r) => r.sourceId === 'wb-sub')
    expect(main?.subTool).toBe('booking-import-workbench')
    expect(main?.raw?.account).toBe('iu')
    expect(sub?.subTool).toBe('booking-import-workbench')
    expect(sub?.raw?.subagentType).toBe('Explore')
    expect(sub?.raw?.account).toBe('iu')
    expect(result.records.find((r) => r.sourceId === 'local-req')?.subTool).toBeFalsy()
  })

  test('an environment whose login no registry account holds keeps no account: the writer falls back to iu', async () => {
    const configDir = join(homeDir, '.claude-import-dashboard')
    const project = join(configDir, 'projects', '-Users-test-epos-import-dashboard-athena')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'session-w.jsonl'), environmentLine('wb-main', 'claude-opus-5-5'))
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const main = result.records.find((r) => r.sourceId === 'wb-main')
    expect(main?.subTool).toBe('booking-import-workbench')
    expect(main?.raw?.account).toBeUndefined()
  })

  describe('saved offset counts bytes', () => {
    // A request whose text is multibyte: 3 bytes per "€", so characters < bytes.
    const multibyteLine = (requestId: string) =>
      `${JSON.stringify({
        type: 'assistant',
        requestId,
        sessionId: 'session-1',
        timestamp: new Date().toISOString(),
        message: {
          id: `msg-${requestId}`,
          model: 'claude-sonnet-5',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'text', text: '€'.repeat(50) }],
        },
      })}\n`
    const none = async () => ({ ok: true, logsOk: true, codexOk: true, usageJsonlOk: true })
    const offsetOf = (cursor: string | null | undefined, file: string) =>
      (JSON.parse(cursor ?? '{}') as Record<string, number>)[file]

    test('the offset equals the file size in bytes, so the next poll re-reads nothing and a later line is read whole', async () => {
      setSyncOverrideForTest(none)
      const file = join(localDir, 'multibyte.jsonl')
      writeFileSync(file, multibyteLine('m1') + multibyteLine('m2'))
      expect(Buffer.byteLength(multibyteLine('m1'))).toBeGreaterThan(multibyteLine('m1').length)

      const first = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(first.records.map((r) => r.sourceId).sort()).toEqual(['m1', 'm2'])
      expect(offsetOf(first.cursor, file)).toBe(statSync(file).size)

      const idle = await claudeCodeCollector.collect({
        cursor: first.cursor ?? null,
        full: false,
        log,
      })
      expect(idle.records).toEqual([])

      appendFileSync(file, multibyteLine('m3'))
      const next = await claudeCodeCollector.collect({
        cursor: first.cursor ?? null,
        full: false,
        log,
      })
      expect(next.records.map((r) => r.sourceId)).toEqual(['m3'])
      expect(offsetOf(next.cursor, file)).toBe(statSync(file).size)
    })

    test('a cursor saved by the old character-index code (short of the true offset) loses no line and moves to the exact offset', async () => {
      setSyncOverrideForTest(none)
      const file = join(localDir, 'legacy.jsonl')
      const l1 = multibyteLine('l1')
      writeFileSync(file, l1)
      // What the old code stored: from + character index of the last newline + 1 = the line's length in characters.
      const legacy = JSON.stringify({ [file]: l1.length })
      appendFileSync(file, multibyteLine('l2'))

      const result = await claudeCodeCollector.collect({ cursor: legacy, full: false, log })
      expect(result.records.map((r) => r.sourceId)).toContain('l2')
      expect(offsetOf(result.cursor, file)).toBe(statSync(file).size)
    })
  })

  test("a failed sync still reports the local root's records with the note surfaced", async () => {
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    setSyncOverrideForTest(async () => ({
      ok: false,
      note: 'iumac projects rsync exit 1',
      logsOk: false,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    // Per ingest.ts:69, a note only demotes a run to `skipped` when records is
    // also empty — records.length > 0 here means the run reports `ok`. This
    // pins the exact behaviour that used to be wrong: the note used to be
    // swallowed whenever any local record came in.
    expect(result.records.length).toBeGreaterThan(0)
    expect(result.note).toBe('iumac projects rsync exit 1')
  })

  test('advanceOffsets: false emits mirror records without advancing the mirror offset (no logs mirror at all)', async () => {
    const mirrorProjectsDir = iumacProjectsDir()
    mkdirSync(mirrorProjectsDir, { recursive: true })
    const mirrorFile = join(mirrorProjectsDir, 'mirror-session.jsonl')
    writeFileSync(mirrorFile, assistantLine('mirror-req'))
    // Deliberately no iumacLogsDir() at all — hasMirroredLogs() is false, so a
    // failed logs leg must withhold the mirror offset.

    setSyncOverrideForTest(async () => ({
      ok: false,
      note: 'iumac logs rsync exit 1',
      logsOk: false,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const mirrorRecord = result.records.find((r) => r.sourceId === 'mirror-req')
    expect(mirrorRecord).toBeDefined()

    const offsets = JSON.parse(result.cursor ?? '{}') as Record<string, number>
    expect(offsets[mirrorFile]).toBeUndefined()
  })

  test('a failed logs leg with an existing logs mirror still advances offsets (bounded staleness)', async () => {
    const mirrorProjectsDir = iumacProjectsDir()
    mkdirSync(mirrorProjectsDir, { recursive: true })
    const mirrorFile = join(mirrorProjectsDir, 'mirror-session.jsonl')
    writeFileSync(mirrorFile, assistantLine('mirror-req'))

    const logsDir = iumacLogsDir()
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, '2026-08-06.jsonl'),
      `${JSON.stringify({ event: 'session_env', data: { session: 's', base_url: null } })}\n`,
    )

    setSyncOverrideForTest(async () => ({
      ok: false,
      note: 'iumac projects rsync exit 1',
      logsOk: false,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const offsets = JSON.parse(result.cursor ?? '{}') as Record<string, number>
    expect(offsets[mirrorFile]).toBeGreaterThan(0)
  })

  test("a session_env line with a lane stamps sub_tool on that session's rows", async () => {
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    writeFileSync(
      join(localLogsDir, '2026-09-10.jsonl'),
      `${JSON.stringify({
        event: 'session_env',
        data: { session: 'session-1', base_url: null, lane: 'agent-gateway:review' },
      })}\n`,
    )

    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'local-req')
    expect(record?.subTool).toBe('agent-gateway:review')
  })

  test('a session_env line without a lane leaves sub_tool null', async () => {
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    writeFileSync(
      join(localLogsDir, '2026-09-10.jsonl'),
      `${JSON.stringify({ event: 'session_env', data: { session: 'session-1', base_url: null } })}\n`,
    )

    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'local-req')
    expect(record?.subTool).toBeFalsy()
  })

  test('no session_env line at all falls back to the agent-gateway-sessions.jsonl time-window join', async () => {
    const line = `${JSON.stringify({
      type: 'assistant',
      requestId: 'worker-req',
      sessionId: 'session-1',
      timestamp: '2026-09-24T18:22:30.000Z',
      cwd: '/Users/jkrumm/SourceRoot/agent-gateway',
      message: {
        id: 'msg-worker-req',
        model: 'deepseek-flash',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), line)
    // No session_env line for session-1 at all (pruned, or older than the
    // hook) — getSessionLane returns undefined, the only case the fallback
    // should engage for.
    writeFileSync(
      process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG!,
      `${JSON.stringify({
        tool: 'review:router',
        project: '/Users/jkrumm/SourceRoot/agent-gateway',
        tsStart: '2026-09-24T18:22:19.444Z',
        tsEnd: '2026-09-24T18:22:35.797Z',
      })}\n`,
    )

    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'worker-req')
    expect(record?.subTool).toBe('agent-gateway:review')
  })

  test('a session_env line without a lane does NOT fall back, even when an agent-gateway window matches', async () => {
    // The bug this guards against: a manual `c`/`ca` session (session_env line
    // exists, no USAGE_LANE set) whose timestamp happens to fall inside an
    // unrelated, concurrent agent-gateway window must stay unattributed rather than
    // being mislabeled as that agent-gateway tool.
    const line = `${JSON.stringify({
      type: 'assistant',
      requestId: 'manual-req',
      sessionId: 'session-1',
      timestamp: '2026-09-24T18:22:30.000Z',
      cwd: '/Users/jkrumm/SourceRoot/agent-gateway',
      message: {
        id: 'msg-manual-req',
        model: 'claude-sonnet-5',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), line)
    writeFileSync(
      join(localLogsDir, '2026-09-10.jsonl'),
      `${JSON.stringify({ event: 'session_env', data: { session: 'session-1', base_url: 'https://iu' } })}\n`,
    )
    writeFileSync(
      process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG!,
      `${JSON.stringify({
        tool: 'review:router',
        project: '/Users/jkrumm/SourceRoot/agent-gateway',
        tsStart: '2026-09-24T18:22:19.444Z',
        tsEnd: '2026-09-24T18:22:35.797Z',
      })}\n`,
    )

    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'manual-req')
    expect(record?.subTool).toBeFalsy()
  })

  // stampLane precedence: explicit session lane > agent-gateway window (only with no
  // session_env line at all and a sdk-cli/absent entrypoint) > entrypoint lane.
  describe('stampLane precedence', () => {
    const windowTs = '2026-09-24T18:22:30.000Z'
    const syncOk = async () => ({ ok: true, logsOk: true, codexOk: true, usageJsonlOk: true })

    function writeTranscript(entrypoint: string | undefined): void {
      writeFileSync(
        join(localDir, 'local-session.jsonl'),
        `${JSON.stringify({
          type: 'assistant',
          requestId: 'req',
          sessionId: 'session-1',
          timestamp: windowTs,
          cwd: '/Users/jkrumm/SourceRoot/agent-gateway',
          ...(entrypoint ? { entrypoint } : {}),
          message: {
            id: 'msg',
            model: 'claude-sonnet-5',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        })}\n`,
      )
    }

    function writeAgentGatewayWindow(): void {
      writeFileSync(
        process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG!,
        `${JSON.stringify({
          tool: 'review:router',
          project: '/Users/jkrumm/SourceRoot/agent-gateway',
          tsStart: '2026-09-24T18:22:19.444Z',
          tsEnd: '2026-09-24T18:22:35.797Z',
        })}\n`,
      )
    }

    function writeEnvLine(data: Record<string, unknown>): void {
      writeFileSync(
        join(localLogsDir, '2026-09-10.jsonl'),
        `${JSON.stringify({ event: 'session_env', data: { session: 'session-1', base_url: null, ...data } })}\n`,
      )
    }

    async function collectSubTool(): Promise<string | null | undefined> {
      setSyncOverrideForTest(syncOk)
      const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      return result.records[0]?.subTool
    }

    test('an explicit session lane beats the entrypoint, whatever it is', async () => {
      writeTranscript('cli')
      writeEnvLine({ lane: 'wave' })
      expect(await collectSubTool()).toBe('wave')
    })

    test('a cli session without an env line is never agent-gateway-stamped, even inside a window', async () => {
      writeTranscript('cli')
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBe('interactive')
    })

    test('a claude-desktop session without an env line is never agent-gateway-stamped either', async () => {
      writeTranscript('claude-desktop')
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBe('desktop')
    })

    test('an sdk-cli session without an env line takes the agent-gateway window', async () => {
      writeTranscript('sdk-cli')
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBe('agent-gateway:review')
    })

    test('an sdk-cli session without an env line and no window is headless', async () => {
      writeTranscript('sdk-cli')
      expect(await collectSubTool()).toBe('headless')
    })

    test('a missing entrypoint without an env line still takes the agent-gateway window, else stays null', async () => {
      writeTranscript(undefined)
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBe('agent-gateway:review')

      resetAgentGatewayWindowsCacheForTest()
      writeFileSync(process.env.AGENT_GATEWAY_SESSIONS_USAGE_LOG!, '')
      expect(await collectSubTool()).toBeNull()
    })

    test('an env line without a lane uses the entrypoint lane, never the window', async () => {
      writeTranscript('cli')
      writeEnvLine({ base_url: 'https://iu' })
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBe('interactive')
    })

    test('an env line without a lane and an unknown entrypoint stays null', async () => {
      writeTranscript('vscode')
      writeEnvLine({})
      writeAgentGatewayWindow()
      expect(await collectSubTool()).toBeNull()
    })

    test('raw.entrypoint is recorded on success and API-error rows', async () => {
      const ok = {
        type: 'assistant',
        requestId: 'req-ok',
        sessionId: 'session-1',
        timestamp: windowTs,
        entrypoint: 'cli',
        message: {
          id: 'm',
          model: 'claude-sonnet-5',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      }
      const err = {
        type: 'assistant',
        uuid: 'err-1',
        sessionId: 'session-1',
        timestamp: windowTs,
        entrypoint: 'cli',
        isApiErrorMessage: true,
        message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
      }
      writeFileSync(
        join(localDir, 'local-session.jsonl'),
        `${JSON.stringify(ok)}\n${JSON.stringify(err)}\n`,
      )
      setSyncOverrideForTest(syncOk)
      const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

      expect(result.records).toHaveLength(2)
      for (const r of result.records) {
        expect(r.raw?.entrypoint).toBe('cli')
        expect(r.subTool).toBe('interactive')
      }
    })
  })

  describe('attribution: effort, factory role, subagents', () => {
    const sync = async () => ({ ok: true, logsOk: true, codexOk: true, usageJsonlOk: true })
    const line = (extra: Record<string, unknown>) =>
      `${JSON.stringify({
        type: 'assistant',
        requestId: 'req-1',
        sessionId: 'parent-1',
        timestamp: new Date().toISOString(),
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-5',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        ...extra,
      })}\n`

    test('effort comes off the assistant line, perTurnEffort is the fallback, absent stays absent', async () => {
      writeFileSync(
        join(localDir, 's.jsonl'),
        line({ requestId: 'a', effort: 'xhigh' }) +
          line({ requestId: 'b', perTurnEffort: 'low' }) +
          line({ requestId: 'c' }),
      )
      setSyncOverrideForTest(sync)
      const { records } = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      const effort = (id: string) => records.find((r) => r.sourceId === id)?.raw?.effort
      expect(effort('a')).toBe('xhigh')
      expect(effort('b')).toBe('low')
      expect(effort('c')).toBeUndefined()
    })

    test("the session_env line's factory role and spawn key ride on every record of the session", async () => {
      writeFileSync(join(localDir, 's.jsonl'), line({}))
      writeFileSync(
        join(localLogsDir, '2026-10-30.jsonl'),
        `${JSON.stringify({ event: 'session_env', data: { session: 'parent-1', lane: 'wave', factory_role: 'lead', factory_session: 'spawn-9' } })}\n`,
      )
      setSyncOverrideForTest(sync)
      const { records } = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      expect(records[0]?.raw).toMatchObject({ factoryRole: 'lead', factorySession: 'spawn-9' })
    })

    test('a subagent line carries its type (attributionAgent), agent id and the parent session', async () => {
      const dir = join(localDir, 'proj', 'parent-1', 'subagents')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'agent-abc.jsonl'),
        line({ isSidechain: true, agentId: 'abc', attributionAgent: 'verifier', effort: 'medium' }),
      )
      setSyncOverrideForTest(sync)
      const { records } = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      expect(records[0]?.raw).toMatchObject({
        sessionId: 'parent-1',
        subagentType: 'verifier',
        agentId: 'abc',
        parentSessionId: 'parent-1',
        effort: 'medium',
      })
    })

    test('a subagent line without attributionAgent takes the type from the sibling meta.json, else unknown', async () => {
      const dir = join(localDir, 'proj', 'parent-1', 'subagents')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'agent-m.jsonl'),
        line({ requestId: 'm', isSidechain: true, agentId: 'm' }),
      )
      writeFileSync(join(dir, 'agent-m.meta.json'), JSON.stringify({ agentType: 'Explore' }))
      writeFileSync(
        join(dir, 'agent-n.jsonl'),
        line({ requestId: 'n', isSidechain: true, agentId: 'n' }),
      )
      setSyncOverrideForTest(sync)
      const { records } = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      expect(records.find((r) => r.sourceId === 'm')?.raw?.subagentType).toBe('Explore')
      expect(records.find((r) => r.sourceId === 'n')?.raw?.subagentType).toBe('unknown')
    })

    test('a main-transcript line has no subagent fields', async () => {
      writeFileSync(join(localDir, 's.jsonl'), line({ isSidechain: false }))
      setSyncOverrideForTest(sync)
      const { records } = await claudeCodeCollector.collect({ cursor: null, full: true, log })
      expect(records[0]?.raw).not.toHaveProperty('subagentType')
      expect(records[0]?.raw).not.toHaveProperty('agentId')
    })
  })

  test('splits the nested thinking tokens out of output_tokens', async () => {
    const line = `${JSON.stringify({
      type: 'assistant',
      requestId: 'thinking-req',
      sessionId: 'session-1',
      timestamp: new Date().toISOString(),
      message: {
        id: 'msg-thinking-req',
        model: 'claude-sonnet-5',
        usage: {
          input_tokens: 10,
          output_tokens: 994,
          output_tokens_details: { thinking_tokens: 764 },
        },
      },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), line)
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'thinking-req')
    expect(record?.outputTokens).toBe(230)
    expect(record?.reasoningTokens).toBe(764)
    expect(record?.raw).toHaveProperty('nestedReasoningSplit', true)
  })

  test('a response with no thinking usage defaults reasoningTokens to 0', async () => {
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'local-req')
    expect(record?.reasoningTokens).toBe(0)
  })

  test('a local API-error line (isApiErrorMessage) becomes a zero-token error row', async () => {
    const errorLine = `${JSON.stringify({
      type: 'assistant',
      uuid: 'err-uuid-1',
      sessionId: 'session-1',
      timestamp: new Date().toISOString(),
      cwd: '/Users/j/proj',
      error: 'rate_limit',
      isApiErrorMessage: true,
      apiErrorStatus: 429,
      message: {
        model: '<synthetic>',
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), errorLine)
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    expect(result.records).toHaveLength(1)
    const record = result.records[0]!
    expect(record.sourceId).toBe('err-uuid-1')
    expect(record.outcome).toBe('error')
    expect(record.inputTokens).toBe(0)
    expect(record.outputTokens).toBe(0)
    expect(record.raw?.error).toBe('rate_limit')
    expect(record.raw?.apiErrorStatus).toBe(429)
  })

  test('a synthetic line with no isApiErrorMessage is still dropped', async () => {
    const line = `${JSON.stringify({
      type: 'assistant',
      uuid: 'synthetic-uuid',
      sessionId: 'session-1',
      timestamp: new Date().toISOString(),
      message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), line)
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    expect(result.records).toHaveLength(0)
  })

  test("derives duration_ms from the gap to the parentUuid's timestamp", async () => {
    const parentTs = '2026-09-10T10:00:00.000Z'
    const childTs = '2026-09-10T10:00:03.500Z'
    const parentLine = `${JSON.stringify({
      type: 'user',
      uuid: 'parent-uuid',
      sessionId: 'session-1',
      timestamp: parentTs,
    })}\n`
    const childLine = `${JSON.stringify({
      type: 'assistant',
      uuid: 'child-uuid',
      parentUuid: 'parent-uuid',
      requestId: 'duration-req',
      sessionId: 'session-1',
      timestamp: childTs,
      message: {
        id: 'msg-duration-req',
        model: 'claude-sonnet-5',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })}\n`
    writeFileSync(join(localDir, 'local-session.jsonl'), parentLine + childLine)
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'duration-req')
    expect(record?.durationMs).toBe(3500)
  })

  test('measures a reply of several lines from the message that asked for it, past the tool calls and results between them', async () => {
    const at = (s: number) => new Date(Date.UTC(2026, 8, 10, 10, 0, s)).toISOString()
    const line = (uuid: string, parentUuid: string | null, s: number, rest: object) =>
      `${JSON.stringify({ uuid, parentUuid, sessionId: 'session-1', timestamp: at(s), ...rest })}\n`
    const reply = (requestId: string) => ({
      type: 'assistant',
      requestId,
      message: {
        id: `msg-${requestId}`,
        model: 'claude-sonnet-5',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })
    writeFileSync(
      join(localDir, 'local-session.jsonl'),
      line('u1', null, 0, { type: 'user' }) +
        line('a1', 'u1', 4, reply('first')) +
        line('a2', 'a1', 5, reply('first')) +
        line('r1', 'a2', 6, { type: 'user' }) +
        line('s1', 'r1', 6, {
          type: 'assistant',
          message: { id: 'inner-tool-call', model: '<synthetic>', usage: { output_tokens: 0 } },
        }) +
        line('r1b', 's1', 7, { type: 'user' }) +
        line('a3', 'r1b', 9, reply('first')) +
        line('r2', 'a3', 20, { type: 'user' }) +
        line('n1', 'r2', 27, { type: 'attachment' }) +
        line('b1', 'n1', 27, reply('second')) +
        line('b2', 'b1', 28, reply('second')),
    )
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const last = (id: string) => result.records.findLast((r) => r.sourceId === id)?.durationMs
    expect([last('first'), last('second')]).toEqual([9000, 8000])
  })

  test("duration_ms is null when the parentUuid isn't in the same read (e.g. a resumed offset)", async () => {
    writeFileSync(join(localDir, 'local-session.jsonl'), assistantLine('local-req'))
    setSyncOverrideForTest(async () => ({
      ok: true,
      logsOk: true,
      codexOk: true,
      usageJsonlOk: true,
    }))

    const result = await claudeCodeCollector.collect({ cursor: null, full: true, log })

    const record = result.records.find((r) => r.sourceId === 'local-req')
    expect(record?.durationMs).toBeNull()
  })

  describe('session events', () => {
    const skillBody = (name: string) =>
      `Base directory for this skill: /skills/${name}\n\nUse ${name} carefully.`
    const jsonl = (...lines: object[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('')
    const skillCall = (id: string, skill: string, ts: string, extra: object = {}) => ({
      type: 'assistant',
      requestId: `req-${id}`,
      sessionId: 'sess-1',
      timestamp: ts,
      message: {
        id: `msg-${id}`,
        model: 'claude-sonnet-5',
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [
          {
            type: 'tool_use',
            id,
            name: 'Skill',
            input: { skill, args: 'free text that must never be stored' },
          },
        ],
      },
      ...extra,
    })
    const skillText = (id: string, content: unknown, ts: string, extra: object = {}) => ({
      type: 'user',
      isMeta: true,
      sourceToolUseID: id,
      sessionId: 'sess-1',
      timestamp: ts,
      message: { role: 'user', content },
      ...extra,
    })
    const boundary = {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb-1',
      sessionId: 'sess-1',
      isSidechain: false,
      timestamp: '2026-10-30T10:05:00.000Z',
      compactMetadata: {
        trigger: 'auto',
        preTokens: 477695,
        postTokens: 20548,
        durationMs: 28093,
        extra: 'ignored',
      },
    }

    test('compactions, skill calls and their sizes are emitted; a size line in a later chunk and a subagent file included', async () => {
      const main = join(localDir, 'proj', 'sess-1.jsonl')
      mkdirSync(join(localDir, 'proj', 'sess-1', 'subagents'), { recursive: true })
      writeFileSync(
        main,
        jsonl(
          JSON.parse(assistantLine('plain')),
          skillCall('toolu_a', 'alpha', '2026-10-30T10:00:00.000Z'),
          skillText(
            'toolu_a',
            [{ type: 'text', text: skillBody('alpha') }],
            '2026-10-30T10:00:01.000Z',
          ),
          boundary,
          skillCall('toolu_b', 'beta', '2026-10-30T10:10:00.000Z'),
          skillCall('toolu_c', 'gamma', '2026-10-30T10:11:00.000Z'),
        ),
      )
      writeFileSync(
        join(localDir, 'proj', 'sess-1', 'subagents', 'agent-ag1.jsonl'),
        jsonl(
          skillCall('toolu_d', 'delta', '2026-10-30T10:20:00.000Z', {
            isSidechain: true,
            agentId: 'ag1',
          }),
          skillText('toolu_d', skillBody('delta'), '2026-10-30T10:20:01.000Z', {
            isSidechain: true,
            agentId: 'ag1',
          }),
        ),
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))

      const first = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      const byId = (events: typeof first.events) =>
        [...(events ?? [])]
          .filter((e) => e.kind !== 'tool')
          .sort((a, b) => (a.eventId + a.ts < b.eventId + b.ts ? -1 : 1))
      expect(byId(first.events)).toEqual([
        {
          eventId: 'cb-1',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'compaction',
          ts: '2026-10-30T10:05:00.000Z',
          detail: { trigger: 'auto', preTokens: 477695, postTokens: 20548, durationMs: 28093 },
        },
        {
          eventId: 'toolu_a',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'skill',
          ts: '2026-10-30T10:00:00.000Z',
          name: 'alpha',
        },
        {
          eventId: 'toolu_a',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'skill',
          ts: '2026-10-30T10:00:01.000Z',
          sizeChars: skillBody('alpha').length,
        },
        {
          eventId: 'toolu_b',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'skill',
          ts: '2026-10-30T10:10:00.000Z',
          name: 'beta',
        },
        {
          eventId: 'toolu_c',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'skill',
          ts: '2026-10-30T10:11:00.000Z',
          name: 'gamma',
        },
        {
          eventId: 'toolu_d',
          sessionId: 'sess-1',
          agentId: 'ag1',
          kind: 'skill',
          ts: '2026-10-30T10:20:00.000Z',
          name: 'delta',
        },
        {
          eventId: 'toolu_d',
          sessionId: 'sess-1',
          agentId: 'ag1',
          kind: 'skill',
          ts: '2026-10-30T10:20:01.000Z',
          sizeChars: skillBody('delta').length,
        },
      ])
      expect(JSON.stringify(first.events)).not.toContain('free text')
      expect(JSON.stringify(first.events)).not.toContain('args')
      // Every tool_use block is also a `tool` event (id prefixed, name only), the subagent's in its own session.
      expect(
        (first.events ?? [])
          .filter((e) => e.kind === 'tool')
          .map((e) => [e.eventId, e.agentId, e.name])
          .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0)),
      ).toEqual([
        ['tool:toolu_a', undefined, 'Skill'],
        ['tool:toolu_b', undefined, 'Skill'],
        ['tool:toolu_c', undefined, 'Skill'],
        ['tool:toolu_d', 'ag1', 'Skill'],
      ])
      // Records are untouched by events: only the plain assistant line and the skill-call lines carry usage.
      expect(first.records.map((r) => r.sourceId).sort()).toEqual([
        'plain',
        'req-toolu_a',
        'req-toolu_b',
        'req-toolu_c',
        'req-toolu_d',
      ])

      // beta's size line arrives in the next poll; only it is emitted, keyed by the same tool_use id.
      appendFileSync(
        main,
        jsonl(
          skillText(
            'toolu_b',
            [
              { type: 'text', text: 'Base directory for this skill: /s/b\n\n' },
              { type: 'text', text: 'second block' },
            ],
            '2026-10-30T10:10:02.000Z',
          ),
        ),
      )
      const second = await claudeCodeCollector.collect({ cursor: first.cursor, full: false, log })
      expect(second.events).toEqual([
        {
          eventId: 'toolu_b',
          sessionId: 'sess-1',
          agentId: undefined,
          kind: 'skill',
          ts: '2026-10-30T10:10:02.000Z',
          sizeChars: 'Base directory for this skill: /s/b\n\n'.length + 'second block'.length,
        },
      ])
    })

    test('a line with an invalid timestamp is no event; the valid events around it are still emitted', async () => {
      writeFileSync(
        join(localDir, 'sess-3.jsonl'),
        jsonl(
          { ...boundary, uuid: 'cb-bad', timestamp: 'not a date' },
          { ...boundary, uuid: 'cb-year0', timestamp: '0000-01-01T00:00:00.000Z' },
          { ...boundary, uuid: 'cb-object', timestamp: { toString: null, valueOf: null } },
          { ...boundary, uuid: 'cb-ok' },
          skillCall('toolu_t', 'theta', 'yesterday-ish'),
          skillCall('toolu_ok', 'iota', '2026-10-30T10:30:00.000Z'),
        ),
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const result = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(result.events?.map((e) => e.eventId)).toEqual(['cb-ok', 'tool:toolu_ok', 'toolu_ok'])
    })

    test('a Skill call is found whatever the JSON spacing', async () => {
      const spaced = JSON.stringify(
        skillCall('toolu_sp', 'kappa', '2026-10-30T10:40:00.000Z'),
      ).replace('"name":"Skill"', '"name": "Skill"')
      expect(spaced).toContain('"name": "Skill"')
      writeFileSync(join(localDir, 'sess-4.jsonl'), `${spaced}\n`)
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const result = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(result.events?.map((e) => [e.eventId, e.name])).toEqual([
        ['tool:toolu_sp', 'Skill'],
        ['toolu_sp', 'kappa'],
      ])
    })

    test('every tool_use block is one tool event by name; a block without an id and the input are not', async () => {
      const toolLine = (ts: string, content: object[], extra: object = {}) => ({
        type: 'assistant',
        requestId: `req-${ts}`,
        sessionId: 'sess-6',
        timestamp: ts,
        message: {
          id: `msg-${ts}`,
          model: 'claude-sonnet-5',
          usage: { input_tokens: 1, output_tokens: 1 },
          content,
        },
        ...extra,
      })
      writeFileSync(
        join(localDir, 'sess-6.jsonl'),
        jsonl(
          toolLine('2026-10-30T11:00:00.000Z', [
            { type: 'text', text: 'running' },
            { type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: '/secret/path' } },
            {
              type: 'tool_use',
              id: 'toolu_b',
              name: 'mcp__easel__chart',
              input: { cmd: 'rm -rf' },
            },
            { type: 'tool_use', name: 'NoId', input: {} },
          ]),
          // the same tool_use id on a repeated line is one event after the database upsert, not a second source of truth here
          toolLine(
            '2026-10-30T11:00:01.000Z',
            [{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: {} }],
            {
              isSidechain: true,
              agentId: 'ag9',
            },
          ),
        ),
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const result = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(result.events?.map((e) => [e.kind, e.eventId, e.agentId, e.name])).toEqual([
        ['tool', 'tool:toolu_r', undefined, 'Read'],
        ['tool', 'tool:toolu_b', undefined, 'mcp__easel__chart'],
        ['tool', 'tool:toolu_a', 'ag9', 'Agent'],
      ])
      expect(JSON.stringify(result.events)).not.toContain('secret')
      expect(JSON.stringify(result.events)).not.toContain('rm -rf')
    })

    test('a tool_result block is the second half of its call: result size, outcome and error kind, never the text', async () => {
      const resultLine = (ts: string, content: object[], extra: object = {}) => ({
        type: 'user',
        sessionId: 'sess-7',
        timestamp: ts,
        message: { role: 'user', content },
        ...extra,
      })
      writeFileSync(
        join(localDir, 'sess-7.jsonl'),
        jsonl(
          resultLine('2026-10-30T12:00:01.000Z', [
            { type: 'tool_result', tool_use_id: 'toolu_ok', content: 'secret file body' },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_err',
              is_error: true,
              content: [
                { type: 'text', text: 'Exit code 2\n' },
                { type: 'image', source: { data: 'AAAA' } },
                { type: 'text', text: 'boom' },
              ],
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_edit',
              is_error: true,
              content: 'String to replace not found in file.',
            },
            {
              type: 'tool_result',
              tool_use_id: 'toolu_odd',
              is_error: true,
              content: 'something else',
            },
            { type: 'tool_result', content: 'no id' },
            { type: 'text', text: 'plain user text' },
          ]),
          resultLine(
            '2026-10-30T12:00:02.000Z',
            [{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'x' }],
            {
              isSidechain: true,
              agentId: 'ag7',
            },
          ),
        ),
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const result = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(
        result.events?.map((e) => [e.kind, e.eventId, e.agentId, e.name, e.sizeChars, e.detail]),
      ).toEqual([
        ['tool', 'tool:toolu_ok', undefined, undefined, 16, { outcome: 'ok' }],
        [
          'tool',
          'tool:toolu_err',
          undefined,
          undefined,
          16,
          { outcome: 'error', kind: 'command exit non-zero' },
        ],
        [
          'tool',
          'tool:toolu_edit',
          undefined,
          undefined,
          36,
          { outcome: 'error', kind: 'edit string not found' },
        ],
        ['tool', 'tool:toolu_odd', undefined, undefined, 14, { outcome: 'error', kind: 'other' }],
        ['tool', 'tool:toolu_sub', 'ag7', undefined, 1, { outcome: 'ok' }],
      ])
      expect(JSON.stringify(result.events)).not.toContain('secret')
      expect(JSON.stringify(result.events)).not.toContain('boom')
    })

    test('a size line is emitted only when the message text itself is skill text', async () => {
      writeFileSync(
        join(localDir, 'sess-5.jsonl'),
        jsonl(
          // the marker sits in another field of an unrelated meta line
          {
            ...skillText('toolu_m', 'ordinary meta text', '2026-10-30T10:50:00.000Z'),
            note: 'Base directory for this skill: elsewhere',
          },
          skillText(
            'toolu_n',
            [
              { type: 'text', text: 'not a skill' },
              { type: 'text', text: 'Base directory for this skill' },
            ],
            '2026-10-30T10:50:01.000Z',
          ),
          skillText(
            'toolu_ok',
            [
              { type: 'text', text: 'Base directory for this skill: /s' },
              { type: 'text', text: 'body' },
            ],
            '2026-10-30T10:50:02.000Z',
          ),
        ),
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const result = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(result.events?.map((e) => [e.eventId, e.sizeChars])).toEqual([
        ['toolu_ok', 'Base directory for this skill: /s'.length + 4],
      ])
    })

    test("a non-skill meta line, a boundary-looking user text and a malformed line emit nothing; multibyte lines do not lose the next chunk's events", async () => {
      const main = join(localDir, 'sess-2.jsonl')
      writeFileSync(
        main,
        jsonl(
          {
            type: 'user',
            isMeta: true,
            sourceToolUseID: 'toolu_x',
            sessionId: 'sess-2',
            timestamp: '2026-10-30T10:00:00.000Z',
            message: { content: 'plain meta' },
          },
          {
            type: 'user',
            sessionId: 'sess-2',
            timestamp: '2026-10-30T10:00:01.000Z',
            message: { content: 'the word compact_boundary in "compact_boundary" text' },
          },
          {
            type: 'assistant',
            requestId: 'mb',
            sessionId: 'sess-2',
            timestamp: '2026-10-30T10:00:02.000Z',
            message: {
              id: 'm',
              model: 'claude-sonnet-5',
              usage: { input_tokens: 1, output_tokens: 1 },
              content: [{ type: 'text', text: 'ÄÖÜ → 日本語 🙂 '.repeat(40) }],
            },
          },
        ) + '{"type":"assistant","name":"Skill" broken\n',
      )
      setSyncOverrideForTest(async () => ({
        ok: true,
        logsOk: true,
        codexOk: true,
        usageJsonlOk: true,
      }))
      const first = await claudeCodeCollector.collect({ cursor: null, full: false, log })
      expect(first.events).toEqual([])

      appendFileSync(
        main,
        jsonl(skillCall('toolu_z', 'zeta', '2026-10-30T11:00:00.000Z', { sessionId: 'sess-2' })),
      )
      const second = await claudeCodeCollector.collect({ cursor: first.cursor, full: false, log })
      expect(second.events?.map((e) => [e.eventId, e.name])).toEqual([
        ['tool:toolu_z', 'Skill'],
        ['toolu_z', 'zeta'],
      ])
    })
  })
})

describe('readNewBytes: a transcript deleted after the walk', () => {
  test('returns the bytes past the offset of a file that exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-new-bytes-'))
    try {
      const file = join(dir, 'agent-a1.jsonl')
      writeFileSync(file, 'abcdef')
      expect(new TextDecoder().decode((await readNewBytes(file, 2)) ?? new Uint8Array())).toBe(
        'cdef',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('returns null when nothing is past the offset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-new-bytes-'))
    try {
      const file = join(dir, 'agent-a1.jsonl')
      writeFileSync(file, 'abc')
      expect(await readNewBytes(file, 3)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('returns null for a file that vanished, instead of throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-new-bytes-'))
    try {
      expect(await readNewBytes(join(dir, 'agent-gone.jsonl'), 0)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
