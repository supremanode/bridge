/**
 * The bridge's loops towards the relay (v4 T59), apart from main() so they run
 * against a fake relay in the tests with short timers.
 *
 * Idle, one bridge makes about four relay requests a minute:
 *  - one long-poll held open for a task or a Stop request;
 *  - the session list when it changed, else once a minute;
 *  - for each live session, what its file gained, else a small keep-alive once a minute.
 * While a task runs the task poll is blocked, so a second held request listens
 * for Stop requests and the session list goes out every 20 seconds to keep the
 * bridge online.
 */

/** One answer of GET /v1/pending-question, whichever shape it has. */
export interface PollResult {
  task: any | null;
  /** Live sessions the user pressed Stop on. */
  interrupts: string[];
  /** True when the relay returned the `x-relay-interrupts` header: it puts Stop requests into this poll. */
  capable: boolean;
  /** v4 T61: a fresh capability token the relay sent before the current one ends. */
  capToken?: string;
  /** Widgets v2 W12: the relay wants the tunnel socket (a full-app session is starting). */
  tunnelWanted?: boolean;
  /** v4 Block M: control messages for this bridge (spawn, bridge.stop, bridge.restart), from the relay. */
  controls?: BridgeControlMessage[];
}

/** One control message as the relay sends it (v4 Block M). The bridge only reads `id`, `kind` and `payload`. */
export interface BridgeControlMessage {
  id: string;
  kind: "spawn" | "bridge.stop" | "bridge.restart" | string;
  payload: Record<string, unknown>;
}

/** Keeps the control messages of a poll answer that have an id and a kind. */
export function parseControls(body: any): BridgeControlMessage[] {
  if (!Array.isArray(body?.controls)) return [];
  return body.controls.flatMap((c: any) => {
    if (!c || typeof c !== "object" || typeof c.id !== "string" || !c.id || typeof c.kind !== "string" || !c.kind) return [];
    return [{ id: c.id, kind: c.kind, payload: c.payload && typeof c.payload === "object" ? c.payload : {} }];
  });
}

/** Reads a poll answer: a task, `{ interrupts: [...] }` on its own, or nothing (204, bad body). */
export function parsePollReply(body: any, capableHeader: string | null | undefined): PollResult | null {
  if (!body || typeof body !== "object") return null;
  const interrupts = Array.isArray(body.interrupts) ? body.interrupts.filter((s: unknown): s is string => typeof s === "string" && !!s) : [];
  const capToken = typeof body.capToken === "string" && body.capToken.length > 40 && body.capToken.includes(".") ? body.capToken : undefined;
  const tunnelWanted = body.tunnelWanted === true ? true : undefined;
  const controls = parseControls(body);
  return { task: typeof body.id === "string" && body.id ? body : null, interrupts, capable: capableHeader === "1", capToken, tunnelWanted, ...(controls.length ? { controls } : {}) };
}

/** Reads a GET /v1/pending-interrupt answer. */
export function parseInterruptReply(body: any): string[] {
  if (!body || typeof body !== "object" || !Array.isArray(body.sessions)) return [];
  return body.sessions.filter((s: unknown): s is string => typeof s === "string" && !!s);
}

export interface LoopTimings {
  /** True to hold the task poll open (`?wait=`), false to poll every `pollIntervalMs`. */
  longPoll: boolean;
  /** Pause between two long-polls. */
  pollGapMs: number;
  /** Pause between two polls in legacy mode. */
  pollIntervalMs: number;
  /** Pause after a failed tick. */
  errorBackoffMs: number;
  /** How often the session list is checked (it is sent when changed, else on its own schedule). */
  sessionsEveryMs: number;
  /** How often the live sessions' files are checked. */
  historyEveryMs: number;
  /** Wait after start before the first history check (the file index is warming up). */
  historyStartDelayMs: number;
  /** How long the relay may hold a Stop request open. */
  interruptWaitMs: number;
  /** Pause after a held Stop request returned. */
  interruptGapMs: number;
  /** How often to ask for Stop requests again when the relay does not hold the request. */
  safetyPollMs: number;
  /** Pause between two Stop polls against a relay that does not put them into the task poll. */
  legacyPollMs: number;
  /** How often an idle Stop loop looks whether a task has started. */
  idleCheckMs: number;
}

export const DEFAULT_TIMINGS: LoopTimings = {
  longPoll: true,
  pollGapMs: 250,
  pollIntervalMs: 2_000,
  errorBackoffMs: 3_000,
  sessionsEveryMs: 10_000,
  historyEveryMs: 3_000,
  historyStartDelayMs: 2_000,
  interruptWaitMs: 25_000,
  interruptGapMs: 250,
  safetyPollMs: 15_000,
  legacyPollMs: 1_500,
  idleCheckMs: 500,
};

export interface LoopOptions {
  /** One task poll. Returns a task to run, Stop requests to forward, or nothing. */
  poll: () => Promise<PollResult | null>;
  /** Runs a claimed task to its end. Blocks the poll loop, as it always did. */
  runTask: (task: any) => Promise<void>;
  /** Forwards a Stop request to a live session. */
  interrupt: (sessionName: string) => Promise<void>;
  /** Asks the relay for Stop requests; `waitMs` > 0 asks it to hold the request until one arrives. */
  interruptPoll: (waitMs: number) => Promise<string[]>;
  /** True once the relay showed it returns Stop requests with the task poll. */
  interruptsInPoll: () => boolean;
  /** Pause before the next Stop poll while the relay does not put them into the task poll. */
  legacyPollMs: () => number;
  /** True while a task runs. */
  isBusy: () => boolean;
  pushSessions: () => Promise<void>;
  pushHistory: () => Promise<void>;
  /** v4 T61: keeps a fresh capability token the relay sent with a poll answer. */
  acceptToken?: (token: string) => void;
  /** Widgets v2 W12: makes sure the tunnel socket is open (the relay asked for it in this answer). */
  openTunnel?: () => void;
  /** v4 Block M: runs a control message (spawn, bridge.stop, bridge.restart) before any task of the same answer. */
  control?: (c: BridgeControlMessage) => Promise<void>;
  timings?: Partial<LoopTimings>;
  log?: (message: string) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const ignore = () => {};

/** Starts the loops; `stop()` ends them at process exit (the timers keep Node alive otherwise). */
export function startLoops(o: LoopOptions): { stop(): void } {
  const timings: LoopTimings = { ...DEFAULT_TIMINGS, ...o.timings };
  let stopped = false;

  const forward = async (names: string[]) => {
    for (const name of names) {
      try { await o.interrupt(name); o.log?.(`⏹ interrupt → ${name}`); }
      catch (e) { o.log?.(`[interrupt] ${name} failed: ${e instanceof Error ? e.message : e}`); }
    }
  };

  // Task loop — SEQUENTIAL self-scheduling, not setInterval: a 25s long-poll
  // held open while setInterval keeps firing would stack parallel held
  // connections (and a fixed interval could double-claim while a task was
  // still executing). One poll in flight at a time. A Stop request is
  // forwarded before the task of the same answer starts, so it can never hit
  // that task's first turn.
  void (async () => {
    for (;;) {
      try {
        const reply = await o.poll();
        // A renewed token is kept before anything else, so it is never lost with the task.
        if (reply?.capToken) o.acceptToken?.(reply.capToken);
        // The tunnel opens before the task runs: the task's answer may wait on it.
        if (reply?.tunnelWanted) o.openTunnel?.();
        if (reply?.interrupts.length) await forward(reply.interrupts);
        // v4 Block M: a control message goes first; a stop or restart must not wait behind a task.
        for (const c of reply?.controls ?? []) {
          try { await o.control?.(c); } catch (e) { o.log?.(`[control] ${c.kind} ${c.id} failed: ${e instanceof Error ? e.message : e}`); }
        }
        if (reply?.task) await o.runTask(reply.task);
        await sleep(timings.longPoll ? timings.pollGapMs : timings.pollIntervalMs);
      } catch (e) {
        o.log?.(`[tick] ${e instanceof Error ? e.message : e}`);
        await sleep(timings.errorBackoffMs);
      }
      if (stopped) return;
    }
  })();

  // Stop loop. A relay that returns Stop requests with the task poll needs
  // this only while a task runs: then the task poll is blocked, so one request
  // is held open and returns the moment the user presses Stop. A relay without
  // that field keeps the old separate poll.
  void (async () => {
    for (;;) {
      await sleep(timings.idleCheckMs);
      if (stopped) return;
      if (!o.interruptsInPoll()) {
        try { await forward(await o.interruptPoll(0)); } catch { /* relay unreachable — tried again on the next beat */ }
        await sleep(o.legacyPollMs());
        continue;
      }
      if (!o.isBusy()) continue;
      const started = Date.now();
      let sessions: string[] = [];
      try { sessions = await o.interruptPoll(timings.interruptWaitMs); } catch { /* retried below */ }
      await forward(sessions);
      // Answered at once with nothing: this relay does not hold the request —
      // ask again on the safety cadence instead of spinning.
      const fastAndEmpty = !sessions.length && Date.now() - started < Math.min(1_000, timings.interruptWaitMs / 2);
      await sleep(fastAndEmpty ? timings.safetyPollMs : timings.interruptGapMs);
      if (stopped) return;
    }
  })();

  // Session and history checks. Each checks its own gate and sends only when
  // something changed or its keep-alive is due.
  o.pushSessions().catch(ignore);
  const sessionsTimer = setInterval(() => { o.pushSessions().catch(ignore); }, timings.sessionsEveryMs);
  const historyStart = setTimeout(() => { o.pushHistory().catch(ignore); }, timings.historyStartDelayMs);
  const historyTimer = setInterval(() => { o.pushHistory().catch(ignore); }, timings.historyEveryMs);

  return {
    stop() {
      stopped = true;
      clearInterval(sessionsTimer);
      clearTimeout(historyStart);
      clearInterval(historyTimer);
    },
  };
}
