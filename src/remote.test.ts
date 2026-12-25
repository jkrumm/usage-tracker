import { describe, expect, test } from 'bun:test'
import { SYNC_BUDGET_MS, legLimits, resolveIumacLabel, runCopy } from './remote.ts'

// No test runs rsync or ssh: resolveIumacLabel is the pure decision core of iumacMachineLabel(), and runCopy,
// the copy step, takes its command and budget, so a shell stands in for rsync and its ssh child.

describe('resolveIumacLabel', () => {
  test('env override wins over everything', () => {
    expect(
      resolveIumacLabel({
        envLabel: 'MacBook Pro (M2 Max)',
        diskLabel: 'stale cached label',
        probedLabel: 'probed label',
      }),
    ).toBe('MacBook Pro (M2 Max)')
  })

  test('trims a whitespace-padded env override', () => {
    expect(
      resolveIumacLabel({
        envLabel: '  MacBook Pro (M2 Max)  ',
        diskLabel: null,
        probedLabel: null,
      }),
    ).toBe('MacBook Pro (M2 Max)')
  })

  test('blank env override falls through to the disk cache', () => {
    expect(
      resolveIumacLabel({ envLabel: '   ', diskLabel: 'MacBook Pro (M2 Max)', probedLabel: null }),
    ).toBe('MacBook Pro (M2 Max)')
  })

  test('disk cache wins over a fresh probe', () => {
    expect(
      resolveIumacLabel({
        envLabel: undefined,
        diskLabel: 'cached label',
        probedLabel: 'probed label',
      }),
    ).toBe('cached label')
  })

  test('probe wins when neither env nor disk cache is set', () => {
    expect(
      resolveIumacLabel({
        envLabel: undefined,
        diskLabel: null,
        probedLabel: 'MacBook Pro (M2 Max)',
      }),
    ).toBe('MacBook Pro (M2 Max)')
  })

  test('falls back to the literal iumac when every source is empty', () => {
    expect(resolveIumacLabel({ envLabel: undefined, diskLabel: null, probedLabel: null })).toBe(
      'iumac',
    )
  })
})

describe('legLimits', () => {
  test('a full budget keeps the per-leg limits', () => {
    expect(legLimits(SYNC_BUDGET_MS)).toEqual({ spawnMs: 75_000, rsyncS: 60 })
  })

  test('a nearly spent budget caps both timers', () => {
    expect(legLimits(20_000)).toEqual({ spawnMs: 20_000, rsyncS: 20 })
  })

  test('too little left skips the leg', () => {
    expect(legLimits(4_999)).toBeNull()
    expect(legLimits(0)).toBeNull()
    expect(legLimits(-1)).toBeNull()
  })
})

/** Gone within a second: an orphan's reaping lags its SIGKILL by a moment. */
async function isGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await Bun.sleep(10)
  }
  return false
}

describe('runCopy', () => {
  // The shell is rsync, the background sleep is the ssh child that inherits the stderr pipe.
  const copy = async (tail: string) => {
    const started = Date.now()
    const result = await runCopy(['/bin/sh', '-c', `sleep 60 & echo "$$ $!" >&2; ${tail}`], 500)
    const [leader = 0, child = 0] = (result.stderr.split('\n')[0] ?? '').split(' ').map(Number)
    return { ...result, ms: Date.now() - started, leader, child }
  }

  test.each([
    { name: 'a killed copy', tail: 'sleep 60', exitCode: 137 },
    { name: 'a copy that failed by itself', tail: 'exit 23', exitCode: 23 },
  ])('$name whose child keeps the pipe open ends within the budget', async ({ tail, exitCode }) => {
    const result = await copy(tail)
    expect(result.exitCode).toBe(exitCode)
    expect(result.ms).toBeLessThan(5_000)
    expect(result.leader).toBeGreaterThan(0)
    expect(result.child).toBeGreaterThan(0)
    expect(await isGone(-result.leader)).toBe(true)
    expect(await isGone(result.child)).toBe(true)
  })

  test('a copy that ends by itself keeps its exit code and stderr', async () => {
    expect(await runCopy(['/bin/sh', '-c', 'echo gone >&2; exit 23'], 5_000)).toEqual({
      exitCode: 23,
      stderr: 'gone\n',
    })
  })
})
