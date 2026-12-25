import { describe, expect, test } from 'bun:test'

// Runs the CLI against a dead database: a usage error must be refused before anything connects.
function cli(args: string[], debug = false) {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    USAGE_PG_URL: 'postgres://nobody@127.0.0.1:1/none',
  }
  delete env.DEBUG
  if (debug) env.DEBUG = '1'
  return Bun.spawnSync(['bun', 'run', 'src/cli.ts', ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

describe('a usage error exits 2 in one line, before connecting', () => {
  const cases: [string[], string][] = [
    [['stats', '--since', '7d'], '--since'],
    [['stats', '--since'], '--since needs a value'],
    [['stats', '--since', '0'], '--since'],
    [['billing-audit', '--since', 'x'], '--since'],
    [['budget', '--key', 'nope'], '--key'],
    [['iu-portal', '--key', 'nope'], '--key'],
    [['ingest', '--source', 'nope'], '--source'],
    [['quota', '--days'], '--days needs a value'],
    [['window', '--account'], '--account needs a value'],
    [['report', 'weekly', '--out'], '--out needs a value'],
    [['reprice', '--dryrun'], 'unknown flag "--dryrun" for reprice'],
    [['repair', '--dryrun'], 'unknown flag "--dryrun" for repair'],
    [['pin', '-dry-run'], 'unknown flag "-dry-run" for pin'],
    [['ingest', '--source=codex'], 'unknown flag'],
    [['health', '--full'], 'unknown flag'],
    [['pg-migrate', '--dry-run'], 'unknown flag'],
    [['prices-sync', '--dry-run'], 'unknown flag'],
    [['prices-seed-history', '--sinse', '2026-05-01'], 'unknown flag "--sinse"'],
  ]
  for (const [args, names] of cases) {
    test(args.join(' '), () => {
      const p = cli(args)
      const stderr = p.stderr.toString()
      expect(p.exitCode).toBe(2)
      expect(stderr.trim().split('\n')).toHaveLength(1)
      expect(stderr).toContain(names)
      expect(p.stdout.toString()).toBe('')
    })
  }

  test('every known flag is accepted', () => {
    for (const args of [
      ['reprice', '--model', 'm', '--dry-run'],
      ['repair', '--dry-run', '--full'],
      ['window', '--fit', '--days', '7'],
    ])
      expect(cli(args).exitCode).not.toBe(2)
  })

  test('a valid --since is not refused', () => {
    expect(cli(['stats', '--since', '7']).exitCode).not.toBe(2)
  })
})

describe('an unexpected failure is one fatal line', () => {
  test('no stack without DEBUG', () => {
    const p = cli(['stats'])
    const lines = p.stderr.toString().trim().split('\n')
    expect(p.exitCode).toBe(1)
    expect(lines[0]?.startsWith('fatal: ')).toBe(true)
    expect(lines.some((line) => /^\s+at /.test(line))).toBe(false)
  })

  test('DEBUG keeps the fatal line', () => {
    const p = cli(['stats'], true)
    expect(p.exitCode).toBe(1)
    expect(p.stderr.toString().startsWith('fatal: ')).toBe(true)
  })
})
