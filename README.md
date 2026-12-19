# @supremanode/bridge

The thin client that connects your machine's coding agents (Claude Code, Codex, pi, and more through ACP) to the [Suprema Node](https://supremanode.com) relay.

Suprema Node is a mobile-first control plane for AI coding agents. The bridge runs on your dev machine, discovers your local agent harnesses, and relays commands + answers between your phone and your agents. This repo is the **open** piece of an open-core product — the relay (smart routing, billing) is closed.

## What it does

- **Live-harness bridge** — runs a coding task on your machine via your installed agent (pi, Claude Code, etc.), streams the answer back to the Suprema app.
- **Interactive sessions** — `--resume` a running named session; deliver messages to a live agent process.
- **Fleet management** — register one bridge per machine; the relay tracks devices + routes tasks by priority.
- **Extension** — optional browser extension pairs with the relay for inline messaging.
- **Approvals** — each user chooses in the Suprema app whether agents ask before acting (default), follow the machine's own settings, or run without asking. The bridge applies that setting per agent; see [Approvals](#approvals).
- **Widgets** — installs, updates and runs [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [OpenClaw](https://github.com/openclaw/openclaw) on this machine, from the Suprema app's Widgets page.
- **Quiet when idle** — about 9 requests a minute to the relay per idle machine (was about 55).

## Install

Create a key in the app (Settings > Machines > Generate key) and run the one-line command it
shows. The `--pair` token carries the relay address and the key, so nothing needs to be typed:

```bash
curl -fsSL https://raw.githubusercontent.com/supremanode/bridge/main/install.sh | bash -s -- --pair <token from the app>
```

Without a token the installer asks for a bridge key (Enter skips; the bridge runs but is not linked until
`BRIDGE_KEY` is added to `~/.suprema/bridge/.env`). Or from source:

```bash
git clone https://github.com/supremanode/bridge.git
cd bridge
pnpm install
RELAY_URL=https://relay.supremanode.com BRIDGE_ID=my-laptop pnpm start
```

## Requirements

- Node.js 22+
- A coding agent installed locally. Supported: Claude Code, Codex, pi. Beta (through ACP unless noted): OpenCode,
  Qwen Code, Goose, GitHub Copilot CLI, Grok, Kimi Code, Google Antigravity, Gemini CLI, Kilo Code, Cursor CLI, and
  Aider (native, one task at a time). Coming soon: MiMo Code.

### Adding another ACP agent

Any agent that speaks the Agent Client Protocol can be added without a new bridge release. Put it in
`~/.suprema/agents.json` and restart the bridge:

```json
[{ "id": "my-agent", "label": "My agent", "command": "my-agent", "args": ["--acp"] }]
```

The file is read on this machine only and must not be writable by other users. It cannot replace a built-in agent.
The bridge keeps an agent only if it answers the ACP handshake; the app then offers it as Beta.
- A Suprema Node account (the relay validates your bridge token)

## How it works

```
Your phone (Suprema app)
       │
       ▼
   Suprema Relay  ◄──── smart routing, metering, billing (closed source)
       │
       ▼
   This bridge  ──►  your local agent (pi / claude / codex)
                          │
                          ▼
                      your codebase
```

The bridge is deliberately thin: it discovers harnesses, forwards prompts, and returns answers. No business logic lives here — that's the relay's job. Read the source; it's small.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `RELAY_URL` | `http://localhost:4000` | Relay endpoint |
| `BRIDGE_ID` | hostname | Friendly device name shown in the app |
| `BRIDGE_TOKEN` | — | Auth token from your Suprema account |
| `BRIDGE_KEY` | — | Bridge key from your Suprema account. If the relay rejects it, the bridge logs `NOT LINKED` and runs no tasks until it is fixed |
| `SUPREMA_APPROVALS` | — | Cap on this machine: `ask`, `machine` or `all`. The stricter of this and the user's setting is used |
| `SUPREMA_TAILNET_VERIFY` | on | `0` turns off the "Tailscale only" approve page on this machine |
| `SUPREMA_VERIFY_PORT` | `9775` | Local port of the approve page (published on the tailnet with `tailscale serve`, HTTPS port 8443, else 10000) |

## Approvals

The setting lives in the Suprema app (Settings > Approvals) and is sent with every task. The stricter of the user's setting and the machine's `SUPREMA_APPROVALS` cap wins. What each setting means per agent:

| Agent | Approve (ask) | Machine settings | Run without asking |
|---|---|---|---|
| Claude Code | asks in the app (Approve / Always allow / Deny) | Claude Code's own permission settings; a step that needs a prompt has no terminal to ask in and is refused | `--dangerously-skip-permissions` |
| pi | asks in the app | no checks (pi has none of its own) | no checks |
| Codex | `--sandbox read-only` (Codex cannot ask outside its own terminal) | Codex's own sandbox | `--dangerously-bypass-approvals-and-sandbox` |
| Hermes | asks in the app through `hermes acp` (needs the ACP add-on, which the installer adds; `hermes acp --check` tells you) | Hermes's own `approvals.mode`; a request it raises still shows in the app | `HERMES_YOLO_MODE=1`, no question |
| OpenClaw | asks in the app through `openclaw acp` when its gateway runs and its exec policy asks (a default install runs everything; a fresh install from the app gets `openclaw exec-policy preset cautious`) | OpenClaw's own exec policy; a request it raises still shows in the app | the bridge approves each request for that one step |

- Claude Code asks through a small permission tool (`permission-mcp.mjs`, built on `gate.mjs`) that shows the question in the app and waits up to 4 minutes. No answer, or a relay that cannot be reached, means "not allowed".
- pi turns started by the bridge load `extension/suprema-approvals`; a message sent into an open pi window goes through `extension/suprema-direct`, which gates that one turn. Restart open pi windows once after updating so the new add-on is loaded.
- Hermes and OpenClaw speak ACP (Agent Client Protocol) over stdio (`src/acp.ts`, `src/widgetAgent.ts`); their permission requests arrive in the app as Approve / Always allow / Deny, mapped back to the options the agent offered (a choice it did not offer is greyed out). Under Approve, an agent that would run unchecked (Hermes `approvals.mode: off`, OpenClaw's default full policy) does not run; the message says how to change that. The bridge reports what each of them can do per machine (`widgets: 2`, `widgetCaps`) every 4 minutes and after an install.
- "Always allow" rules are kept in `~/.suprema/bridge/permissions.json`, keyed on the whole command or on the file. The Approvals page in the app lists them per machine and removes them through this bridge.
- If approvals cannot be set up for a task that needs them, the task is not run.

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/supremanode/bridge/main/uninstall.sh | bash
```

Or by hand. The bridge is one folder, one service and one link:

1. Stop it. Linux with systemd: `systemctl --user disable --now suprema-bridge.service`, then remove
   `~/.config/systemd/user/suprema-bridge.service` and run `systemctl --user daemon-reload`.
   macOS or WSL: `pkill -f "$HOME/.suprema/bridge/dist/index.js"`.
2. Remove the folder: `rm -rf ~/.suprema/bridge`. This deletes the key (`.env`) and your approval rules
   (`permissions.json`) too.
3. Remove the pi add-on link: `rm -f ~/.pi/agent/extensions/suprema-direct`, then restart open pi windows.
4. In the app: Settings > Machines > revoke the key this machine used, and Networks > Remove the machine.

Your agents and their sessions are not touched. Claude Code's permission tool is started by the bridge for
each run, so nothing was added to your Claude Code settings.

## Tailscale only

With "Tailscale only" on (Suprema app, Settings > Security), your machines take commands only from devices you verified through your own tailnet. The bridge publishes a small approve page on this machine's Tailscale address with `tailscale serve` (a real `https://<machine>.ts.net` certificate). The app opens a one-time link there, or shows it as a QR code to scan with a phone that has Tailscale on. Only your Tailscale login can approve; the answer goes to the relay over the bridge's own connection.

Needs: Tailscale running with MagicDNS and HTTPS certificates on (admin console, DNS page). On Linux the installer offers this once when Tailscale is already running (`sudo tailscale set --operator=$USER`); otherwise run it yourself and restart the bridge. The installer never installs Tailscale. The Security page shows the reason when a machine has no approve page.

## License

[Apache License 2.0](./LICENSE) — © 2026 Suprema Node.

The patent grant matters: you can use, modify, and distribute this code, and any patent claims the contributors hold that cover it are licensed to you. See §3 of the License.

## Security

Found a vulnerability? Email **security@supremanode.com** — do not open a public issue. See [SECURITY.md](./SECURITY.md) (if present) or the responsible-disclosure policy on supremanode.com/security.
