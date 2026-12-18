#!/usr/bin/env bash
# Suprema Node — bridge installer.
#
# Usage:  curl -fsSL https://raw.githubusercontent.com/supremanode/bridge/main/install.sh | bash
#        (add:  -s -- --pair <token from the app>  to skip every question)
#    or:  ./install.sh [--relay URL] [--branch main]
#
# What this does:
#   1. checks node + pnpm (or installs pnpm)
#   2. clones the public bridge repo (or updates if present)
#   3. installs deps + builds (compiles TypeScript)
#   4. prompts for the relay URL (or uses --relay)
#   5. writes .env
#   6. installs a systemd user service (Linux) or prints the run command
#
# The bridge polls the relay for tasks and runs them via a detected harness
# (claude-code, codex, pi, etc.). It needs node; it does NOT need the relay's
# Postgres or any DB.
set -euo pipefail

BRIDGE_DIR="${BRIDGE_DIR:-$HOME/.suprema/bridge}"
REPO="${REPO:-https://github.com/supremanode/bridge.git}"
BRANCH="${BRANCH:-main}"
RELAY_URL=""
PAIR_TOKEN="" # v3.31: base64url({r:relay,k:key}) from Settings QR — skips all prompts

# ── arg parse ──────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay)   RELAY_URL="$2"; shift 2 ;;
    --pair)    PAIR_TOKEN="$2"; shift 2 ;;
    --branch)  BRANCH="$2"; shift 2 ;;
    --dir)     BRIDGE_DIR="$2"; shift 2 ;;
    -h|--help) echo "Usage: install.sh [--relay URL] [--pair TOKEN] [--branch main] [--dir PATH]"; exit 0 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

# Decode the pair token early so the relay prompt is skipped entirely.
if [[ -n "$PAIR_TOKEN" ]]; then
  PAIR_JSON="$(printf '%s' "$PAIR_TOKEN" | tr '_-' '/+' | base64 -d 2>/dev/null || true)"
  RELAY_URL="$(printf '%s' "$PAIR_JSON" | sed -n 's/.*"r":"\([^"]*\)".*/\1/p')"
  PAIR_KEY="$(printf '%s' "$PAIR_JSON" | sed -n 's/.*"k":"\([^"]*\)".*/\1/p')"
  if [[ -z "$RELAY_URL" || -z "$PAIR_KEY" ]]; then
    echo "✗ invalid --pair token (no relay/key inside)"
    exit 1
  fi
  echo "✓ pair token decoded — relay: $RELAY_URL"
fi

echo "╔════════════════════════════════════════════╗"
echo "║   Suprema Node — bridge installer          ║"
echo "╚════════════════════════════════════════════╝"
echo "  target: $BRIDGE_DIR"
echo "  repo:   $REPO ($BRANCH)"
echo ""

# ── 1. prerequisites ───────────────────────────────────────────────────────
if ! command -v node >/dev/null 2>&1; then
  echo "✗ node not found. Install Node 20.12+: https://nodejs.org"
  exit 1
fi
echo "✓ node $(node --version)"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "  installing pnpm…"
  npm install -g pnpm >/dev/null 2>&1 || corepack enable pnpm >/dev/null 2>&1 || true
fi
command -v pnpm >/dev/null 2>&1 && echo "✓ pnpm $(pnpm --version)" || { echo "✗ pnpm install failed"; exit 1; }

if ! command -v git >/dev/null 2>&1; then
  echo "✗ git not found. Install git: https://git-scm.com"
  exit 1
fi

# ── 2. clone or update ─────────────────────────────────────────────────────
if [[ -d "$BRIDGE_DIR/.git" ]]; then
  echo "  updating existing clone…"
  git -C "$BRIDGE_DIR" fetch --quiet origin
  git -C "$BRIDGE_DIR" checkout "$BRANCH" --quiet
  git -C "$BRIDGE_DIR" reset --hard "origin/$BRANCH" --quiet
else
  echo "  cloning bridge repo…"
  mkdir -p "$(dirname "$BRIDGE_DIR")"
  git clone --depth 1 --branch "$BRANCH" "$REPO" "$BRIDGE_DIR" --quiet
fi
echo "✓ code at $BRIDGE_DIR"

# ── 3. install deps + build ────────────────────────────────────────────────
echo "  installing dependencies (this takes a minute)…"
# pnpm >=10 blocks dependency build scripts; esbuild needs its postinstall.
[[ -f "$BRIDGE_DIR/pnpm-workspace.yaml" ]] || printf 'allowBuilds:\n  esbuild: true\n' > "$BRIDGE_DIR/pnpm-workspace.yaml"
( cd "$BRIDGE_DIR" && { pnpm install --frozen-lockfile >/dev/null 2>&1 || pnpm install; } ) || { echo "✗ dependency install failed"; exit 1; }
echo "✓ dependencies installed"

echo "  building (compiling TypeScript)…"
( cd "$BRIDGE_DIR" && pnpm build ) >/dev/null || { echo "✗ build failed — run: cd $BRIDGE_DIR && pnpm build"; exit 1; }
echo "✓ build complete"

# ── 4. relay URL + key ─────────────────────────────────────────────────────
# --pair mode: relay + key come from the token, no prompts. Otherwise keep the
# values from an earlier install, else default to the public relay. Prompts read
# from /dev/tty because under `curl … | bash` stdin is the script itself.
DEFAULT_RELAY="https://relay.supremanode.com"
OLD_ENV="$BRIDGE_DIR/.env"
old_val() { [[ -f "$OLD_ENV" ]] && sed -n "s/^$1=//p" "$OLD_ENV" | tail -1 || true; }
[[ -z "$RELAY_URL" ]] && RELAY_URL="$(old_val RELAY_URL)"
[[ "$RELAY_URL" == http://localhost:* || "$RELAY_URL" == http://127.0.0.1:* ]] && RELAY_URL=""
RELAY_URL="${RELAY_URL:-$DEFAULT_RELAY}"
PAIR_KEY="${PAIR_KEY:-$(old_val BRIDGE_KEY)}"
BRIDGE_ID="$(old_val BRIDGE_ID)"
BRIDGE_ID="${BRIDGE_ID:-$(hostname)-$(date +%s | tail -c 5)}"
if [[ -z "$PAIR_KEY" ]] && { : </dev/tty; } 2>/dev/null; then
  echo ""
  echo "  To link this machine to your account, paste a bridge key from the app"
  echo "  (Settings > Machines > Generate key). Press Enter to skip."
  read -r -p "  Bridge key: " PAIR_KEY </dev/tty || PAIR_KEY=""
fi

TS_SELF="$(tailscale ip -4 2>/dev/null | head -1 || true)"
# ── 5. write .env ──────────────────────────────────────────────────────────
cat > "$BRIDGE_DIR/.env" <<EOF
# Suprema Node bridge — generated by install.sh${PAIR_TOKEN:+ (paired)}
BRIDGE_ID=$BRIDGE_ID
RELAY_URL=$RELAY_URL${PAIR_KEY:+
BRIDGE_KEY=$PAIR_KEY}${TS_SELF:+
BRIDGE_URL=http://$TS_SELF:9764}
# poll interval (ms)
BRIDGE_POLL_MS=2000
EOF
chmod 600 "$BRIDGE_DIR/.env"
echo "✓ configured for relay: $RELAY_URL (id: $BRIDGE_ID)${PAIR_KEY:+ · key set}"
[[ -z "$PAIR_KEY" ]] && echo "  ! no bridge key: the bridge runs but will not appear in your account until you add BRIDGE_KEY to $BRIDGE_DIR/.env"

# ── 5b. "Tailscale only" (optional) ────────────────────────────────────────
# Only for machines that already run Tailscale: let the bridge publish its approve
# page on the tailnet (one sudo). Says nothing when Tailscale is absent or set up.
if [[ "$(uname -s)" == "Linux" ]] && command -v tailscale >/dev/null 2>&1 \
   && tailscale status --json 2>/dev/null | grep -q '"BackendState": *"Running"' \
   && ! tailscale debug prefs 2>/dev/null | grep -q "\"OperatorUser\": *\"$USER\"" \
   && { : </dev/tty; } 2>/dev/null; then
  echo ""
  echo "  This machine is on a tailnet. For the optional \"Tailscale only\" mode the bridge"
  echo "  publishes a small approve page on it (runs: sudo tailscale set --operator=$USER)."
  read -r -p "  Allow it? [Y/n] " TS_OK </dev/tty || TS_OK="n"
  if [[ -z "$TS_OK" || "$TS_OK" =~ ^[Yy] ]]; then
    sudo tailscale set --operator="$USER" && echo "✓ approve page allowed" || echo "  ! skipped (sudo failed); run it later if you want the mode"
  fi
fi

# ── 6. start the bridge ────────────────────────────────────────────────────
# systemd user service where it works (Linux with systemd); otherwise (macOS,
# WSL without systemd, containers) a background process with a log file.
STARTED=""
if [[ "$(uname -s)" == "Linux" ]] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/suprema-bridge.service" <<UNIT
[Unit]
Description=Suprema Node bridge — connects relay to local coding agents
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$BRIDGE_DIR
EnvironmentFile=$BRIDGE_DIR/.env
Environment=PATH=$(dirname "$(command -v node)"):$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$(command -v node) $BRIDGE_DIR/dist/index.js
# The app can stop or restart this bridge (v4 Block M05): a stop exits with code 0,
# a restart exits with code 75. With Restart=on-failure systemd starts the bridge again
# only after a non-zero exit (75), and leaves it down after a clean one (0).
# The same two codes elsewhere, checked by reading the docs, not by running them:
#   launchd (macOS), should a plist be added: KeepAlive { SuccessfulExit = false }
#     restarts only after a non-zero exit, so 0 stays down and 75 comes back.
#   Windows services (sc.exe failure ... actions= restart/60000): the recovery
#     actions run after a non-zero exit; a clean exit is not a failure, so 0
#     stays stopped and 75 comes back. NSSM restarts on every exit by default,
#     0 included; set "nssm set <service> AppExit 0 Exit" so a stop stays stopped.
#   The background start-up below (macOS today, WSL without systemd, containers)
#     has no service manager: 0 stays down, and 75 stays down too, so a restart
#     from the app ends with the bridge stopped until it is started again by hand.
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
  pkill -f "$BRIDGE_DIR/dist/index.js" 2>/dev/null || true
  if systemctl --user daemon-reload 2>/dev/null \
     && systemctl --user enable suprema-bridge.service >/dev/null 2>&1 \
     && systemctl --user restart suprema-bridge.service 2>/dev/null; then
    loginctl enable-linger "$USER" >/dev/null 2>&1 || true
    STARTED="systemd"
  fi
fi
if [[ -z "$STARTED" ]]; then
  pkill -f "$BRIDGE_DIR/dist/index.js" 2>/dev/null || true
  ( cd "$BRIDGE_DIR" && nohup node "$BRIDGE_DIR/dist/index.js" >"$BRIDGE_DIR/bridge.log" 2>&1 </dev/null & )
  STARTED="background"
fi
sleep 3

echo ""
echo "╔═══════════════════════════════════════════════════════════════╗"
echo "  Install complete. The bridge is running."
echo ""
if [[ "$STARTED" == "systemd" ]]; then
  echo "  Service:  systemctl --user status suprema-bridge"
  echo "  Logs:     journalctl --user -u suprema-bridge -f"
  echo "  Stop:     systemctl --user stop suprema-bridge"
else
  echo "  Logs:     tail -f $BRIDGE_DIR/bridge.log"
  echo "  Stop:     pkill -f $BRIDGE_DIR/dist/index.js"
  echo "  Restart:  cd $BRIDGE_DIR && pnpm start"
  echo "  Started without a service manager: a restart from the app stops the bridge."
  echo "  Start it again here (above)."
fi
# v4 T61: a short command for the machine: `suprema rotate-key`.
if mkdir -p "$HOME/.local/bin" 2>/dev/null; then
  printf '#!/bin/sh\nexec "%s" "%s/dist/index.js" "$@"\n' "$(command -v node)" "$BRIDGE_DIR" > "$HOME/.local/bin/suprema"
  chmod +x "$HOME/.local/bin/suprema" 2>/dev/null || true
fi
echo ""
echo "  Replace this machine's key after removing it from the account, or when in doubt:"
echo "    ~/.local/bin/suprema rotate-key      then restart the service (above)"
echo ""
echo "  Add a coding agent so it can run tasks, e.g.:"
echo "    npm i -g @anthropic-ai/claude-code   # or: codex, opencode, pi"
echo "╚═══════════════════════════════════════════════════════════════╝"
echo ""
echo "  Open https://app.supremanode.com: this machine (id: $BRIDGE_ID) appears on the Networks page."
