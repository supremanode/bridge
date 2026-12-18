/** Types for gate.mjs (plain ESM, loaded by the bridge build and by pi extensions). */
export declare const POLL_MS: number;
export declare const MAX_WAIT_MS: number;
export declare const OPTIONS: string[];
export declare const CACHE_FILE: string;
export interface GuardedList { actions: string[]; spendOverCredits: number }
export declare function needsApproval(toolName: string, hints?: { readOnlyHint?: boolean } | undefined, input?: unknown, guarded?: GuardedList | null): boolean;
/** v4 X03: a list as the relay sends it (object or JSON text); null when absent or unreadable. */
export declare function parseGuarded(value: unknown): GuardedList | null;
/** v4 X03: "push_main" | "deploy" | "delete" when the list covers the call, else null. */
export declare function guardedAction(guarded: GuardedList | null | undefined, toolName: string, input: unknown): "push_main" | "deploy" | "delete" | null;
export declare function cacheKey(toolName: string, input: unknown): string | null;
export declare function readRules(): Record<string, string>;
export declare function listRules(limit?: number): Array<{ key: string; tool: string; target: string }>;
export declare function removeRule(key: string): boolean;
export declare function clearRules(): void;
export declare function describeInput(toolName: string, input: unknown): string;
export declare function createAsk(o: {
  relayUrl: string;
  taskId: string;
  headers?: Record<string, string>;
  log?: (m: string) => void;
  waitMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}): (question: string, extra?: Record<string, unknown>) => Promise<"approve" | "always" | "deny" | "timeout">;
export declare function createGate(o: {
  relayUrl: string;
  taskId: string;
  headers?: Record<string, string>;
  log?: (m: string) => void;
  waitMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
  guarded?: GuardedList | null;
  autoAllow?: boolean;
}): (toolName: string, input: unknown) => Promise<{ ok: boolean; choice?: string; remembered?: boolean; reason?: string; guarded?: string }>;
