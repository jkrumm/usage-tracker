import { describe, expect, test } from 'bun:test'
import { COSTS_URL, costsQuery, fetchReport, KeyRejected, PortalUnreachable } from './api.ts'
import { apiDaily } from './fixture.ts'

const NOW = new Date('2026-11-26T08:00:00Z')

describe('costsQuery', () => {
  test('daily is the API default window; monthly starts two whole months back', () => {
    expect(costsQuery('daily', NOW)).toBe('?granularity=day')
    expect(costsQuery('monthly', NOW)).toBe('?from=2026-09-01&to=2026-11-26&granularity=month')
    expect(costsQuery('monthly', new Date('2026-01-15T00:00:00Z'))).toBe(
      '?from=2025-11-01&to=2026-01-15&granularity=month',
    )
  })
})

describe('fetchReport', () => {
  test('sends the key as bearer token and assembles the document', async () => {
    const seen: Array<{ url: string; auth: string | null }> = []
    const doc = await fetchReport('k-123', 'daily', {
      now: NOW,
      fetch: async (url, init) => {
        seen.push({ url, auth: new Headers(init.headers).get('authorization') })
        return Response.json(apiDaily)
      },
    })
    expect(seen).toEqual([{ url: `${COSTS_URL}?granularity=day`, auth: 'Bearer k-123' }])
    expect(doc.rows).toHaveLength(2)
    expect(doc.fetched_at).toBe(NOW.toISOString())
  })

  test('401 is a rejected key, a network failure is unreachable, a 500 is a plain error', async () => {
    const answer = (status: number) => async () =>
      Response.json({ error: 'A valid UE key is required' }, { status })
    await expect(fetchReport('k', 'daily', { fetch: answer(401) })).rejects.toBeInstanceOf(
      KeyRejected,
    )
    await expect(
      fetchReport('k', 'daily', {
        fetch: async () => {
          throw new TypeError('fetch failed')
        },
      }),
    ).rejects.toBeInstanceOf(PortalUnreachable)
    const err = await fetchReport('k', 'daily', { fetch: answer(500) }).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(KeyRejected)
    expect((err as Error).message).toContain('HTTP 500')
  })
})
