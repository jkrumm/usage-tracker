import { afterEach, describe, expect, test } from 'bun:test'
import { SpanStatusCode } from 'basalt-server/telemetry'
import { recordingTelemetry } from 'basalt-server/test'
import { runJob, startJobTelemetry, stopTelemetry } from './telemetry.ts'

type Recording = ReturnType<typeof recordingTelemetry>
let recording: Recording | undefined

afterEach(() => {
  recording?.stop()
  recording = undefined
})

describe('runJob', () => {
  test('a root span, one run and one duration point; exit code 0 is ok', async () => {
    recording = recordingTelemetry()
    expect(await runJob('ingest', async () => 0)).toBe(0)
    const points = await recording.metrics()
    recording.stop()

    expect(recording.spans.map((s) => [s.name, s.parentSpanId])).toEqual([
      ['usage.ingest', undefined],
    ])
    const runs = points.filter((p) => p.name === 'basalt.job.runs')
    expect(runs.map((p) => [p.attributes, p.value])).toEqual([
      [{ job: 'ingest', outcome: 'ok' }, 1],
    ])
    const duration = points.filter((p) => p.name === 'basalt.job.duration')
    expect(duration).toHaveLength(1)
    expect(duration[0]?.attributes).toEqual({ job: 'ingest' })
    expect(duration[0]?.value).toMatchObject({ count: 1 })
  })

  test('a non-zero exit code is outcome error and is returned unchanged', async () => {
    recording = recordingTelemetry()
    expect(await runJob('report-weekly', async () => 1)).toBe(1)
    const points = await recording.metrics()
    recording.stop()

    expect(recording.spans.map((s) => s.name)).toEqual(['usage.report'])
    expect(
      points.filter((p) => p.name === 'basalt.job.runs').map((p) => [p.attributes, p.value]),
    ).toEqual([[{ job: 'report-weekly', outcome: 'error' }, 1]])
  })

  test('a throw is rethrown, outcome error, with the error status and no exception event', async () => {
    recording = recordingTelemetry()
    await expect(
      runJob('ingest', async () => {
        throw new Error('secret=hunter2')
      }),
    ).rejects.toThrow('secret=hunter2')
    const points = await recording.metrics()
    recording.stop()

    const [span] = recording.spans
    expect(span?.status.code).toBe(SpanStatusCode.ERROR)
    expect(span?.attributes['error.type']).toBe('Error')
    expect(span?.events).toEqual([])
    expect(points.filter((p) => p.name === 'basalt.job.runs').map((p) => p.attributes)).toEqual([
      { job: 'ingest', outcome: 'error' },
    ])
  })
})

describe('startJobTelemetry', () => {
  test('without an endpoint it starts nothing: a recording can still begin', async () => {
    const saved = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    try {
      startJobTelemetry()
      await stopTelemetry()
      // recordingTelemetry() throws beside a startTelemetry that has an endpoint.
      recording = recordingTelemetry()
      await runJob('ingest', async () => 0)
      expect(recording.spans.map((s) => s.name)).toEqual(['usage.ingest'])
    } finally {
      if (saved !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved
    }
  })

  test('an empty endpoint starts nothing either', async () => {
    const saved = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = ''
    try {
      startJobTelemetry()
      await stopTelemetry()
      recording = recordingTelemetry()
    } finally {
      if (saved === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved
    }
  })
})
