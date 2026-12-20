import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EnvironmentLane } from './lane.ts'
import { type Account, parseAccount } from './models.ts'

// Claude Code environments outside the default ~/.claude: a CLAUDE_CONFIG_DIR that its own launcher starts with project
// settings only, so no global hook runs there and no session_env line is logged. Each entry is one more transcript root
// (`<configDir>/projects/`, subagent files included): every record from it takes the entry's lane, and its account is the
// registry account whose login the config dir holds, read from its .claude.json (not assumed).

export interface ClaudeEnvironment {
  /** Must be one of ENVIRONMENT_LANES (lane.ts). */
  lane: EnvironmentLane
  /** The CLAUDE_CONFIG_DIR; a leading `~/` is the home directory. */
  configDir: string
}

export const CLAUDE_ENVIRONMENTS: readonly ClaudeEnvironment[] = [
  { lane: 'booking-import-workbench', configDir: '~/.claude-import-dashboard' },
]

export interface EnvironmentRoot {
  projectsDir: string
  lane: EnvironmentLane
  /** The Max account whose login the config dir holds; null when no registry account has that login. */
  account: Account | null
}

/** The home directory from HOME (a shell sets it; Bun caches os.homedir() at start, so tests cannot move it by env). */
function userHome(): string {
  return process.env.HOME || homedir()
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(userHome(), path.slice(2)) : path
}

function registryPath(): string {
  return (
    process.env.USAGE_CLAUDE_ACCOUNTS ??
    join(userHome(), 'SourceRoot', 'dotfiles', 'config', 'claude-accounts.json')
  )
}

/** The login (oauthAccount.accountUuid) a .claude.json holds; null when the file is absent or unreadable. */
function loginOf(file: string): string | null {
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      oauthAccount?: { accountUuid?: unknown }
    }
    const uuid = parsed.oauthAccount?.accountUuid
    return typeof uuid === 'string' && uuid ? uuid : null
  } catch {
    return null
  }
}

/** The registry's accounts and the config dir each one uses (null = the default ~/.claude). Absent registry: none. */
function registryAccounts(): { id: Account; dir: string | null }[] {
  const path = registryPath()
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      accounts?: Record<string, { dir?: unknown }>
    }
    return Object.entries(parsed.accounts ?? {}).flatMap(([key, acct]) => {
      const id = parseAccount(key)
      if (!id) return []
      return [{ id, dir: typeof acct?.dir === 'string' && acct.dir ? acct.dir : null }]
    })
  } catch {
    return []
  }
}

/**
 * The registry account whose login is the one the environment's config dir holds. The default account keeps its login in
 * the home directory's .claude.json (its config dir is unset), every other one in its own dir. null when nothing matches.
 */
export function loginAccount(configDir: string): Account | null {
  const login = loginOf(join(expandHome(configDir), '.claude.json'))
  if (!login) return null
  for (const { id, dir } of registryAccounts()) {
    const file =
      dir === null ? join(userHome(), '.claude.json') : join(expandHome(dir), '.claude.json')
    if (loginOf(file) === login) return id
  }
  return null
}

/** The transcript roots of the environments that exist on this host. */
export function claudeEnvironmentRoots(): EnvironmentRoot[] {
  return CLAUDE_ENVIRONMENTS.flatMap(({ lane, configDir }) => {
    const projectsDir = join(expandHome(configDir), 'projects')
    if (!existsSync(projectsDir)) return []
    return [{ projectsDir, lane, account: loginAccount(configDir) }]
  })
}
