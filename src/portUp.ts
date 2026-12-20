/**
 * My Apps P03: is the app behind a port card running? A TCP connect to 127.0.0.1:<port> with a
 * 500 ms timeout, run in the background and at most once every 30 s per port, so the status
 * header never waits for it. The answer is read the next time the header is built.
 */
import { createConnection } from "node:net";

export const PORT_CHECK_TIMEOUT_MS = 500;
export const PORT_CHECK_EVERY_MS = 30_000;

export function tcpCheck(port: number, timeoutMs = PORT_CHECK_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const end = (up: boolean) => { socket.destroy(); resolve(up); };
    socket.setTimeout(timeoutMs, () => end(false));
    socket.once("connect", () => end(true));
    socket.once("error", () => end(false));
  });
}

export interface PortWatcher {
  /** The last answer for a port; undefined until the first check has finished. */
  get(port: number): boolean | undefined;
  /** Starts a background check for each port not checked within `everyMs`. Never waits. */
  touch(ports: readonly number[]): void;
}

export function createPortWatcher(o: { check?: (port: number) => Promise<boolean>; now?: () => number; everyMs?: number } = {}): PortWatcher {
  const check = o.check ?? tcpCheck;
  const now = o.now ?? Date.now;
  const every = o.everyMs ?? PORT_CHECK_EVERY_MS;
  const answers = new Map<number, boolean>();
  const startedAt = new Map<number, number>();
  return {
    get: (port) => answers.get(port),
    touch(ports) {
      const t = now();
      for (const port of new Set(ports)) {
        const last = startedAt.get(port);
        if (last !== undefined && t - last < every) continue;
        startedAt.set(port, t);
        void check(port).then((up) => { answers.set(port, up); }, () => { answers.set(port, false); });
      }
      // Ports of cards that were removed are forgotten.
      if (startedAt.size > 500) for (const p of [...startedAt.keys()]) if (!ports.includes(p)) { startedAt.delete(p); answers.delete(p); }
    },
  };
}

/** The one watcher the bridge uses. */
export const portWatcher: PortWatcher = createPortWatcher();
