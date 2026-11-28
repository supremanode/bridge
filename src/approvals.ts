/** Approval mode for agent actions. The user picks it in the app; the machine
 *  owner may cap it with SUPREMA_APPROVALS. The stricter of the two wins, and
 *  anything unknown means "ask". */
export type ApprovalMode = "ask" | "machine" | "all";const RANK: Record<ApprovalMode, number> = { ask: 0, machine: 1, all: 2 };
const valid = (m: unknown): m is ApprovalMode => typeof m === "string" && m in RANK;

export function effectiveApprovals(fromUser: unknown, machineCap = process.env.SUPREMA_APPROVALS): ApprovalMode {
  const user = valid(fromUser) ? fromUser : "ask";
  const cap = valid(machineCap) ? machineCap : "all";
  return RANK[user] <= RANK[cap] ? user : cap;
}

/** Claude Code flags for a mode. "ask" needs the gate config file. */
export function claudeApprovalArgs(mode: ApprovalMode, gateConfig: string | null): string[] {
  if (mode === "all") return ["--dangerously-skip-permissions"];
  if (mode === "ask" && gateConfig) return ["--mcp-config", gateConfig, "--permission-prompt-tool", "mcp__suprema__suprema_request_permission"];
  return []; // machine: the agent's own settings on this machine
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
