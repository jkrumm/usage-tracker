/**
 * The repo's whole use of basalt-server/telemetry. Only the `ingest` and `report weekly` jobs export: a process of either
 * starts the SDK when OTEL_EXPORTER_OTLP_ENDPOINT is set (the LaunchAgent plists set it to the host agent's loopback
 * receiver), records one root span and the two basalt.job.* metrics, and flushes before it exits. Every other command, a test
 * and a manual `make ingest` export nothing. Names and attributes are fixed strings; never an id, a path or an error text.
 */
import { join } from 'node:path'
import { metrics, startTelemetry, withSpan, type Telemetry } from 'basalt-server/telemetry'
import { log } from './log.ts'

export type JobName = 'ingest' | 'report-weekly'

const SPAN_NAMES: Record<JobName, string> = {
  ingest: 'usage.ingest',
  'report-weekly': 'usage.report',
}

const REPO_ROOT = join(import.meta.dir, '..')

let started: Telemetry | undefined

/** HEAD of this checkout (the LaunchAgent runs it), or null when git cannot say. */
function headSha(): string | null {
  try {
    const out = Bun.spawnSync(['git', '-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const sha = out.exitCode === 0 ? out.stdout.toString().trim() : ''
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null
  } catch {
    return null
  }
}

/**
 * Starts the exporters for a job process. Starts nothing without an endpoint, and nothing (one warn line) when the sha
 * is unknown: a prod resource without one is refused. Call once, before `runJob`.
 */
export function startJobTelemetry(): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  if (!endpoint || started) return
  const gitSha = headSha()
  if (gitSha === null) {
    log.warn('telemetry: git sha unknown, nothing exported')
    return
  }
  try {
    started = startTelemetry({
      serviceName: 'usage-tracker',
      namespace: 'usage-tracker',
      appEnv: process.env.APP_ENV === 'prod' ? 'prod' : 'dev',
      gitSha,
      // The host's collector agent stamps host.name.
      hostName: '',
      endpoint,
      eventLoopLag: false,
    })
  } catch (err) {
    log.warn(`telemetry: not started: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Runs a job's `fn` (its exit code) inside the root span and records `basalt.job.runs` and `basalt.job.duration`. A throw
 * is an error outcome and is rethrown. The error text stays in the log: no exception event is recorded.
 */
export async function runJob(job: JobName, fn: () => Promise<number>): Promise<number> {
  // After startTelemetry: an instrument created earlier stays silent.
  const meter = metrics.getMeter('usage-tracker')
  const runs = meter.createCounter('basalt.job.runs')
  const duration = meter.createHistogram('basalt.job.duration', { unit: 'ms' })
  const t0 = performance.now()
  let outcome: 'ok' | 'error' = 'error'
  try {
    const code = await withSpan(SPAN_NAMES[job], { recordException: false }, fn)
    outcome = code === 0 ? 'ok' : 'error'
    return code
  } finally {
    runs.add(1, { job, outcome })
    duration.record(performance.now() - t0, { job })
  }
}

/** Sends what is buffered; bounded at 1.5 s and never rejects. Call before `process.exit`. */
export async function stopTelemetry(): Promise<void> {
  const telemetry = started
  started = undefined
  await telemetry?.shutdown()
}
