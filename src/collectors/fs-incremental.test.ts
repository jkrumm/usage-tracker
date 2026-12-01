import { afterEach, expect, test } from 'bun:test'
import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readNewLines, walkJsonlFiles } from './fs-incremental.ts'

let dir = ''
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

test('finds .jsonl files at any depth', async () => {
  dir = await mkdtemp(join(tmpdir(), 'walk-'))
  await mkdir(join(dir, 'a', 'b'), { recursive: true })
  await writeFile(join(dir, 'a', 'b', 'x.jsonl'), '{}\n')
  await writeFile(join(dir, 'a', 'ignore.txt'), '')
  expect(await walkJsonlFiles(dir)).toEqual([join(dir, 'a', 'b', 'x.jsonl')])
})

test('a missing root still throws (callers decide)', async () => {
  dir = await mkdtemp(join(tmpdir(), 'walk-'))
  await expect(walkJsonlFiles(join(dir, 'nope'))).rejects.toThrow()
})

test('readNewLines returns a byte offset when multibyte text precedes the last newline', async () => {
  dir = await mkdtemp(join(tmpdir(), 'read-lines-'))
  const path = join(dir, 'x.jsonl')
  const consumed = 'Grüße — 日本語 🚀\nzweite Zeile: ä\n'
  await writeFile(path, `${consumed}half`)
  const first = await readNewLines(path, 0)
  expect(first?.lines).toEqual(['Grüße — 日本語 🚀', 'zweite Zeile: ä'])
  expect(first?.offset).toBe(Buffer.byteLength(consumed))

  await appendFile(path, ' done\n')
  const second = await readNewLines(path, first!.offset)
  expect(second?.lines).toEqual(['half done'])
  expect(second?.offset).toBe(Buffer.byteLength(`${consumed}half done\n`))
})

test('readNewLines returns null for a vanished file and throws on other errors', async () => {
  dir = await mkdtemp(join(tmpdir(), 'read-lines-'))
  expect(await readNewLines(join(dir, 'gone.jsonl'), 0)).toBeNull()
  const path = join(dir, 'x.jsonl')
  await writeFile(path, '{}\n')
  await expect(readNewLines(join(path, 'under-a-file'), 0)).rejects.toThrow('ENOTDIR')
})
