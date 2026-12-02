#!/usr/bin/env bash
# Sets up a fleet on this machine. Safe to run again: it never overwrites a file you already have.
#
#   ./install.sh                    home workspace at ~/fleet-home
#   ./install.sh ~/work/notes       use this folder as the home workspace
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_WS="${1:-$HOME/fleet-home}"
FLEET_HOME="${FLEET_HOME:-$HOME/.fleet}"
BIN="$HOME/.local/bin"
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"

say() { printf '%s\n' "$*"; }
missing=0
need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    say "missing: $1 ($2)"
    missing=1
  fi
}

need node "version 24 or newer; the fleet CLI is TypeScript run directly by node"
need hc "herdr-core, installed with the Herdr app"
need herdr-app "the Herdr app's command line"
need claude "Claude Code; every lead and worker is a Claude Code session"
need git "worktrees for PR work"
command -v gh >/dev/null 2>&1 || say "note: gh is not installed. PR links, fleet reviews and worktree pruning need it."
[[ "$missing" -eq 0 ]] || { say "Install what is missing, then run this again."; exit 1; }

node_major="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$node_major" -ge 24 ]] || { say "node $node_major found, 24 or newer needed."; exit 1; }

# 1. The commands. An existing link to another copy is left alone and reported.
mkdir -p "$BIN"
link() {
  local target="$1" name="$2"
  if [[ -e "$BIN/$name" || -L "$BIN/$name" ]]; then
    if [[ "$(readlink "$BIN/$name" 2>/dev/null || true)" == "$target" ]]; then
      say "ok: $name already points here"
    else
      say "kept: $BIN/$name already exists and points elsewhere. Remove it and run this again to switch."
    fi
    return
  fi
  ln -s "$target" "$BIN/$name"
  say "linked: $name"
}
link "$REPO/tool/bin/fleet" fleet
link "$REPO/tool/bin/fleet-send" f
case ":$PATH:" in *":$BIN:"*) ;; *) say "note: add $BIN to your PATH." ;; esac

# 2. The home workspace: briefs, preferences, days off. Existing files are never replaced.
mkdir -p "$HOME_WS/leads"
copy_new() {
  local src="$1" dest="$2"
  if [[ -e "$dest" ]]; then say "kept: $dest"; else cp "$src" "$dest"; say "created: $dest"; fi
}
for f in "$REPO"/template/leads/*.md; do copy_new "$f" "$HOME_WS/leads/$(basename "$f")"; done
copy_new "$REPO/template/preferences.md" "$HOME_WS/preferences.md"
copy_new "$REPO/template/days-off.md" "$HOME_WS/days-off.md"

# 2b. The send-off skill, so any Claude Code session can hand a request to a worker.
SKILL_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/send-off"
mkdir -p "$SKILL_DIR"
copy_new "$REPO/template/skills/send-off/SKILL.md" "$SKILL_DIR/SKILL.md"

# 3. The config, with the home workspace filled in.
mkdir -p "$FLEET_HOME"
if [[ -e "$FLEET_HOME/config.json" ]]; then
  say "kept: $FLEET_HOME/config.json"
else
  HOME_WS="$HOME_WS" node -e '
    const fs = require("fs")
    const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    c.home = process.env.HOME_WS
    c.owner = process.env.USER || c.owner
    c.utcOffsetHours = -new Date().getTimezoneOffset() / 60
    fs.writeFileSync(process.argv[2], JSON.stringify(c, null, 2) + "\n")
  ' "$REPO/fleet.config.example.json" "$FLEET_HOME/config.json"
  say "created: $FLEET_HOME/config.json (edit owner, repos and leads before fleet up)"
fi

# 4. The queue panel, and cmd-i to open it if that key is free.
"$REPO/tool/bin/fleet-install-mod" && say "installed: Fleet panel"
KEYS="$HERDR_HOME/keys.json"
if [[ -f "$KEYS" ]]; then
  node -e '
    const fs = require("fs")
    const file = process.argv[1]
    const keys = JSON.parse(fs.readFileSync(file, "utf8"))
    keys.global = keys.global || {}
    const bound = Object.entries(keys.global).find(([, v]) => v === "mod.open:fleet")
    if (bound) { console.log(`ok: ${bound[0]} already opens the Fleet panel`); process.exit(0) }
    if (keys.global["cmd-i"]) { console.log(`note: cmd-i is taken. Add a key for "mod.open:fleet" under "global" in ${file}.`); process.exit(0) }
    fs.copyFileSync(file, file + ".before-fleet")
    keys.global["cmd-i"] = "mod.open:fleet"
    fs.writeFileSync(file, JSON.stringify(keys, null, 2) + "\n")
    console.log("bound: cmd-i opens the Fleet panel (old keys saved as keys.json.before-fleet)")
  ' "$KEYS"
else
  say "note: $KEYS not found. Open Herdr once, then bind a key to \"mod.open:fleet\" under \"global\"."
fi

say ""
say "Next:"
say "  1. Edit $FLEET_HOME/config.json: your name, your repos, your leads."
say "  2. Edit the briefs in $HOME_WS/leads/ so each lead knows what to watch."
say "  3. Open Herdr, then run: fleet up"
