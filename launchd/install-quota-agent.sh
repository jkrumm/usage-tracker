#!/usr/bin/env bash
# Render the quota-sample LaunchAgent plist and (re)load it. Idempotent. Separate from the other installers: it never
# touches the ingest, prices or report agents. The 900 s ingest keeps its own quota pass; the table's key dedupes the two.
#
# No secret is written to the plist. `quota-sample` resolves the usage role's Postgres password itself, at spawn,
# through `secrets-run read` (src/pg/connect.ts), so the agent only needs ~/.local/bin on PATH and HOME set.
#
# USAGE_TRACKER_QUOTA_PLIST overrides the output path and implies "do not touch launchd" (a dry render).
set -euo pipefail

LABEL="com.jkrumm.usage-tracker-quota"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Homebrew's path first: the plist keeps it, and a PATH may put another bun ahead.
BUN=/opt/homebrew/bin/bun
[[ -x "$BUN" ]] || BUN="$(command -v bun || true)"
PLIST="${USAGE_TRACKER_QUOTA_PLIST:-$HOME/Library/LaunchAgents/${LABEL}.plist}"

if [[ -z "$BUN" ]]; then
  echo "error: bun not found on PATH" >&2
  exit 1
fi

JOBRUN="$HOME/.local/bin/jobrun"
if [[ ! -x "$JOBRUN" ]]; then
  echo "error: $JOBRUN missing — run 'make setup' in dotfiles" >&2
  exit 1
fi

# The machine label every sample carries, read once here: without it each 60 s run starts system_profiler for it. Only
# the override or the hardware label is pinned, never the hostname fallback of a failed probe.
MACHINE="$(cd "$REPO" && "$BUN" -e 'import { macModel } from "./src/machine.ts"
console.log(process.env.USAGE_MACHINE?.trim() || macModel() || "")')"
MACHINE_ENV=""
if [[ -n "$MACHINE" && "$MACHINE" != *[\<\&]* ]]; then
  MACHINE_ENV="<key>USAGE_MACHINE</key>
        <string>${MACHINE}</string>"
else
  echo "warning: no hardware label — quota-sample derives it on every run" >&2
fi

mkdir -p "$(dirname "$PLIST")"
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT

cat > "$TMP" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>

    <!-- Under jobrun (state in ~/.local/state/jobs, graded by jobs-grade): --every 60 is the cadence the grade
         expects. --timeout 600 is a hang guard, never a time budget: a 1 s run has passed 45 s on a loaded host
         (dotfiles docs/background-jobs.md §Pattern, Deadline). launchd skips a start while a run is still going. -->
    <key>ProgramArguments</key>
    <array>
        <string>${JOBRUN}</string>
        <string>${LABEL}</string>
        <string>--owner</string>
        <string>usage-tracker</string>
        <string>--every</string>
        <string>60</string>
        <string>--timeout</string>
        <string>600</string>
        <string>--</string>
        <string>${BUN}</string>
        <string>run</string>
        <string>${REPO}/src/cli.ts</string>
        <string>quota-sample</string>
    </array>

    <key>WorkingDirectory</key>
    <string>${REPO}</string>

    <key>RunAtLoad</key>
    <true/>

    <key>StartInterval</key>
    <integer>60</integer>

    <!-- ~/Library/Logs, never /tmp (macOS sweeps it). -->
    <key>StandardOutPath</key>
    <string>${HOME}/Library/Logs/usage-tracker-quota.log</string>
    <key>StandardErrorPath</key>
    <string>${HOME}/Library/Logs/usage-tracker-quota.err</string>

    <!-- PATH and HOME are load-bearing: launchd starts an agent with no profile, secrets-run lives in
         ~/.local/bin and resolves its cache relative to HOME. -->
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${HOME}/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
        <key>HOME</key>
        <string>${HOME}</string>
        ${MACHINE_ENV}
    </dict>

    <!-- No ProcessType on purpose: Background throttles CPU and I/O, and on a loaded host the 30 ms claude-account
         read then ran past its timeout several times an hour. -->
</dict>
</plist>
PLIST

plutil -lint "$TMP" >/dev/null
install -m 0600 "$TMP" "$PLIST"

if [[ -n "${USAGE_TRACKER_QUOTA_PLIST:-}" ]]; then
  echo "rendered ${PLIST} (USAGE_TRACKER_QUOTA_PLIST set — launchd untouched)"
  exit 0
fi

source "$(dirname "${BASH_SOURCE[0]}")/reload-lib.sh"
reload_agent "$LABEL" "$PLIST"

echo "installed ${LABEL}"
echo "  plist:  ${PLIST}"
echo "  logs:   ${HOME}/Library/Logs/usage-tracker-quota.log  ${HOME}/Library/Logs/usage-tracker-quota.err"
echo "  every:  60s (quota-sample into usage.quota_samples)"
