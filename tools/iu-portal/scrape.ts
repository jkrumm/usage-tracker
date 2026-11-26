// Refreshes the IU cost report on the MacBook (iumac) for Tinycast: fetches it from the
// portal API (api.ts) with the key read from stdin, writes latest.json and prints one JSON
// document per granularity (NDJSON). The key never touches disk. The mini's collector
// calls the portal API itself; it runs this over the gated ssh literal only to keep the
// MacBook's latest.json fresh. Installed by `make iu-portal-setup` (a MacBook dialog that pulls it from the mini).
//
//   echo "$KEY" | bun scrape.ts [daily] [monthly] [--no-latest]   default: both
//
// Exit codes: 0 ok, 3 key rejected, 1 anything else.
import { renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fetchReport, KeyRejected } from './api.ts'
import { buildLatest } from './latest.ts'
import type { Granularity, PortalDocument } from './parse.ts'

const ROOT = process.env.IU_PORTAL_ROOT ?? join(homedir(), '.local/share/iu-portal')
const LATEST = join(ROOT, 'latest.json')
const REJECTED = 3

/** Tinycast reads this file; atomic so it never sees a half-written one. */
function writeLatest(doc: PortalDocument): void {
  const tmp = `${LATEST}.tmp`
  writeFileSync(tmp, `${JSON.stringify(buildLatest(doc), null, 2)}\n`)
  renameSync(tmp, LATEST)
}

const args = process.argv.slice(2)
const picked = args.filter((a): a is Granularity => a === 'daily' || a === 'monthly')
try {
  const key = (await Bun.stdin.text()).trim()
  if (!key) throw new Error('no API key on stdin')
  for (const g of picked.length > 0 ? picked : (['daily', 'monthly'] as const)) {
    const doc = await fetchReport(key, g)
    if (g === 'daily' && !args.includes('--no-latest')) writeLatest(doc)
    console.log(JSON.stringify(doc))
  }
} catch (err) {
  console.error(`iu-portal: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(err instanceof KeyRejected ? REJECTED : 1)
}
