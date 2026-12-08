import { describe, expect, test } from 'bun:test'
import { poolSizeFor } from './connect'

describe('poolSizeFor', () => {
  test('ingest keeps a pool of 4', () => {
    expect(poolSizeFor('ingest')).toBe(4)
  })

  test.each(['health', 'budget', 'pg-migrate', 'credit'])('%s opens a pool of 2', (command) => {
    expect(poolSizeFor(command)).toBe(2)
  })
})
