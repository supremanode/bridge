/**
 * W19: a machine on a tailnet can serve a recipe's app itself, over Tailscale HTTPS.
 *
 * `tailscale serve` publishes `http://127.0.0.1:<port>` as `https://<this machine's tailnet name>:<port + 10 000>`.
 * Only devices on the user's tailnet can reach that address, and the traffic never passes the relay.
 *
 * Each served port is released again after `SERVE_IDLE_MS` without a new `open`, with
 * `tailscale serve --https=<port + 10 000> off`.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The relay tunnel uses the port itself is out of the question: the offset keeps `tailscale serve` ports apart. */
export const SERVE_OFFSET = 10_000;
export const SERVE_IDLE_MS = 10 * 60_000;
export const SERVE_TIMEOUT_MS = 20_000; // the first `serve` on a name can wait for a certificate
const MAX_PORT = 65_535;

/** The port `tailscale serve` will answer on, or null when the recipe's port does not fit. */
export function servePort(port: number): number | null {
  const p = port + SERVE_OFFSET;
  return Number.isInteger(port) && port > 0 && p <= MAX_PORT ? p : null;
}

export function serveArgs(port: number): string[] | null {
  const p = servePort(port);
  return p === null ? null : ["serve", "--bg", `--https=${p}`, `http://127.0.0.1:${port}`];
}

export function unserveArgs(port: number): string[] | null {
  const p = servePort(port);
  return p === null ? null : ["serve", `--https=${p}`, "off"];
}

/** Where the app then answers, for a machine with the tailnet name `dnsName`. */
export function serveUrl(dnsName: string, port: number): string | null {
  const p = servePort(port);
  return p === null ? null : `https://${dnsName}:${p}/`;
}

export type ServeRunner = (file: string, args: string[], opts: { timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;

export type ServeAnswer = { ok: true; url: string; command: string } | { ok: false; error: string };

export interface TailnetServe {
  /** Publishes the app's port over Tailscale HTTPS; the same port again only extends its time. Never throws. */
  serve(port: number): Promise<ServeAnswer>;
  /** Takes the port off the tailnet again; a failure is only logged. */
  release(port: number): Promise<void>;
  stopAll(): Promise<void>;
  /** For the bridge's exit: the same as `stopAll`, without waiting for a promise. */
  stopAllSync(): void;
  served(): number[];
}

export function serveFailure(e: unknown): string {
  const err = e as { stderr?: string; message?: string } | null;
  const msg = String(err?.stderr || err?.message || "");
  if (/operator|access denied|permission/i.test(msg)) return "Run once on this machine: sudo tailscale set --operator=$USER, then try again.";
  if (/https|cert/i.test(msg)) return "Turn on HTTPS certificates in the Tailscale admin console (DNS page), then try again.";
  if (/not running|connect|socket/i.test(msg)) return "Tailscale is not running on this machine.";
  return `tailscale serve failed: ${msg.split("\n").find((l) => l.trim()) ?? "unknown error"}`.slice(0, 180);
}

interface Served { url: string; timer: NodeJS.Timeout; inflight?: Promise<ServeAnswer>; answer?: ServeAnswer }

/** The commands `tailscale serve` understands, run through `run` (a function, so tests can watch the arguments). */
export function createTailnetServe(o: { dnsName: () => string | null; run?: ServeRunner; idleMs?: number; log?: (m: string) => void }): TailnetServe {
  const runner = o.run ?? (async (file, args, opts) => run(file, args, opts));
  const idleMs = o.idleMs ?? SERVE_IDLE_MS;
  const active = new Map<number, Served>();

  const release = async (port: number): Promise<void> => {
    const s = active.get(port);
    if (!s) return;
    clearTimeout(s.timer);
    active.delete(port);
    const args = unserveArgs(port);
    if (!args) return;
    try { await runner("tailscale", args, { timeout: 5_000, maxBuffer: 1024 * 1024 }); } catch (e) { o.log?.(`tailscale serve off (${port}) failed: ${serveFailure(e)}`); }
  };

  const arm = (port: number, s: Served) => {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { void release(port); }, idleMs);
    s.timer.unref?.();
  };

  return {
    async serve(port) {
      const name = o.dnsName();
      if (!name) return { ok: false, error: "This machine has no Tailscale HTTPS name." };
      const url = serveUrl(name, port);
      const args = serveArgs(port);
      if (!url || !args) return { ok: false, error: `Port ${port} + ${SERVE_OFFSET} does not fit in a TCP port.` };
      const s = active.get(port);
      if (s) { arm(port, s); if (s.answer) return s.answer; return s.inflight!; }
      const made: Served = { url, timer: setTimeout(() => undefined, idleMs) };
      active.set(port, made);
      made.inflight = (async () => {
        try {
          await runner("tailscale", args, { timeout: SERVE_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
          made.answer = { ok: true, url, command: `tailscale ${args.join(" ")}` };
        } catch (e) {
          active.delete(port);
          clearTimeout(made.timer);
          return { ok: false, error: serveFailure(e) };
        } finally {
          made.inflight = undefined;
        }
        arm(port, made);
        return made.answer!;
      })();
      return made.inflight;
    },
    release,
    async stopAll() { await Promise.all([...active.keys()].map(release)); },
    stopAllSync() {
      for (const port of [...active.keys()]) {
        const s = active.get(port)!;
        clearTimeout(s.timer);
        active.delete(port);
        const args = unserveArgs(port);
        if (!args) continue;
        try { execFileSync("tailscale", args, { timeout: 2_000, stdio: "ignore" }); } catch { /* the bridge is on its way out */ }
      }
    },
    served: () => [...active.keys()].sort((a, b) => a - b),
  };
}
