import { statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Shared plumbing for collectors whose source is a tree of append-only JSONL
// files read at a per-file byte offset — claude-code's transcripts and codex's
// rollouts, and whatever comes next. Extracted after the second copy, so a
// third doesn't re-derive the "stop at the last complete line" rule and get it
// subtly wrong.

/**
 * Every `.jsonl` under `root`, at any depth.
 *
 * Walking rather than matching a known layout is deliberate: both sources nest
 * to an open-ended depth (Claude Code's subagents and workflow agents, codex's
 * YYYY/MM/DD buckets), and a layout change should not silently drop files out
 * of the numbers — which is exactly how workflow agents once went uncounted.
 */
export async function walkJsonlFiles(root: string, nested = false): Promise<string[]> {
  const out: string[] = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (err) {
    // A subdirectory deleted between the parent's listing and this scan (an agent worktree
    // torn down mid-run) holds nothing to count. A missing root still throws: callers decide.
    if (nested && (err as NodeJS.ErrnoException).code === 'ENOENT') return out
    throw err
  }
  for (const e of entries) {
    const path = join(root, e.name)
    if (e.isDirectory()) out.push(...(await walkJsonlFiles(path, true)))
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path)
  }
  return out
}

/**
 * The complete lines in `file` after byte `from`, plus the byte offset to persist.
 *
 * Returns null when there is nothing new or only a half-written trailing line
 * (a LaunchAgent tick landing mid-append) — the caller then holds its offset
 * and revisits next run, rather than parsing a truncated record. Also null for
 * a file deleted since the walk listed it: its bytes are gone, so there is
 * nothing to count. Any other failure still throws.
 */
export async function readNewLines(
  file: string,
  from: number,
): Promise<{ lines: string[]; offset: number } | null> {
  let chunk: Uint8Array
  try {
    const size = statSync(file).size
    if (size <= from) return null
    chunk = await Bun.file(file).slice(from, size).bytes()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }

  // The newline is searched in the bytes: the offset is fed back to slice(), and a character index undershoots it
  // after multibyte text.
  const lastNl = chunk.lastIndexOf(0x0a)
  if (lastNl === -1) return null

  const complete = new TextDecoder().decode(chunk.subarray(0, lastNl))
  return { lines: complete.split('\n'), offset: from + lastNl + 1 }
}
