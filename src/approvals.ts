/** Approval mode for agent actions. The user picks it in the app; the machine
 *  owner may cap it with SUPREMA_APPROVALS. The stricter of the two wins, and
 *  anything unknown means "ask". */
import { parseGuarded } from "../gate.mjs";

export type ApprovalMode = "ask" | "machine" | "all";const RANK: Record<ApprovalMode, number> = { ask: 0, machine: 1, all: 2 };
const valid = (m: unknown): m is ApprovalMode => typeof m === "string" && m in RANK;

export function effectiveApprovals(fromUser: unknown, machineCap = process.env.SUPREMA_APPROVALS): ApprovalMode {
  const user = valid(fromUser) ? fromUser : "ask";
  const cap = valid(machineCap) ? machineCap : "all";
  return RANK[user] <= RANK[cap] ? user : cap;
}

/** Claude Code flags for a mode. "ask" needs the gate config file.
 *  v4 X03: `seatbelt` is "Allow everything" with a guarded-actions list that covers
 *  shell commands (the gate then asks for those calls only); Claude Code runs with
 *  the gate instead of the skip flag. */
export function claudeApprovalArgs(mode: ApprovalMode, gateConfig: string | null, seatbelt = false): string[] {
  if (mode === "all" && !seatbelt) return ["--dangerously-skip-permissions"];
  if ((mode === "ask" || seatbelt) && gateConfig) return ["--mcp-config", gateConfig, "--permission-prompt-tool", "mcp__suprema__suprema_request_permission"];
  return []; // machine: the agent's own settings on this machine
}

/** The guarded actions the bridge's own gate can see in a shell command or a tool
 *  name. The other two (send_outside, spend_over) are asked on the relay's MCP path. */
export const SEATBELT_ACTIONS: readonly string[] = ["push_main", "deploy", "delete"];

/** True when "Allow everything" must run Claude Code with the gate for this list. */
export function seatbeltActive(mode: ApprovalMode, guarded: unknown): boolean {
  if (mode !== "all") return false;
  // An object or JSON text, as the relay sends it; anything else counts as off.
  const list = parseGuarded(guarded);
  return !!list && list.actions.some((a) => SEATBELT_ACTIONS.includes(a));
}

/**
 * Codex flags for a mode. `codex exec` cannot ask anyone, so "ask" is the
 * closest thing Codex offers: read-only, it cannot change files or run
 * commands that write. "machine" passes no flag, so Codex's own config on the
 * machine decides (read-only unless the owner changed it).
 */
export function codexApprovalArgs(mode: ApprovalMode): string[] {
  if (mode === "all") return ["--dangerously-bypass-approvals-and-sandbox"];
  if (mode === "ask") return ["--sandbox", "read-only"];
  return [];
}
