#!/usr/bin/env bash
# Suprema Bridge uninstaller — the reverse of install.sh. Removes the service,
# the bridge folder (with its key and approval rules) and the pi add-on link.
# It does not touch your agents or their sessions. After it, revoke the key in
# the app (Settings > Machines) so the machine cannot link again by itself.
set -euo pipefail
BRIDGE_DIR="${BRIDGE_DIR:-$HOME/.suprema/bridge}"
UNIT="$HOME/.config/systemd/user/suprema-bridge.service"
EXT="$HOME/.pi/agent/extensions/suprema-bridge-endpoint"

if [[ "$(uname -s)" == "Linux" ]] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user disable --now suprema-bridge.service >/dev/null 2>&1 || true
fi
if [[ -f "$UNIT" ]]; then
  rm -f "$UNIT"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
# "Tailscale only" approve page: remove the tailscale serve entry that points at the bridge.
if command -v tailscale >/dev/null 2>&1; then
  target="http://127.0.0.1:${SUPREMA_VERIFY_PORT:-9775}"
  ports=$(tailscale serve status --json 2>/dev/null | TARGET="$target" node -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const web = (JSON.parse(s || "{}").Web) || {};
      for (const [hp, v] of Object.entries(web)) if (v?.Handlers?.["/"]?.Proxy === process.env.TARGET) console.log(hp.split(":").pop());
    });' 2>/dev/null || true)
  for p in $ports; do tailscale serve --https="$p" off >/dev/null 2>&1 || true; done
fi

# Background mode (macOS, WSL without systemd): stop the process by its path.
if [[ -d "$BRIDGE_DIR" ]]; then
  pkill -f "$BRIDGE_DIR/dist/index.js" 2>/dev/null || true
  rm -rf "$BRIDGE_DIR"
fi
if [[ -L "$EXT" ]]; then
  rm -f "$EXT"
  echo "Removed the pi add-on link. Restart open pi windows to unload it."
fi
# Link left by earlier versions, when the add-on was called suprema-direct.
[[ -L "$HOME/.pi/agent/extensions/suprema-direct" ]] && rm -f "$HOME/.pi/agent/extensions/suprema-direct"

echo ""
echo "Suprema Bridge removed from this machine."
echo "Last step, in the app: Settings > Machines > revoke the key this machine used,"
echo "and Networks > Remove this machine."
