/**
 * v4 X03: the guarded-actions seatbelt for Claude Code in "Allow everything".
 * A Team member (the list is on by default) runs Claude Code with the gate
 * instead of the skip flag, so a push to main or a delete still asks. An
 * individual with the list off keeps today's launch exactly.
 */
import { describe, expect, it } from "vitest";
import { claudeApprovalArgs, codexApprovalArgs, effectiveApprovals, seatbeltActive, SEATBELT_ACTIONS } from "../approvals.js";

const ALL = ["push_main", "deploy", "delete", "spend_over", "send_outside"];
const list = (actions: string[]) => ({ actions, spendOverCredits: 5000 });
const GATE = "/tmp/suprema-mcp-task-1.json";
const ASK = ["--mcp-config", GATE, "--permission-prompt-tool", "mcp__suprema__suprema_request_permission"];

describe("when the seatbelt is on", () => {
  it("the Team default (all five) turns it on in All mode", () => {
    expect(seatbeltActive("all", list(ALL))).toBe(true);
    expect(seatbeltActive("all", JSON.stringify(list(ALL)))).toBe(true);
  });
  it("one shell rule on the list is enough; the two relay-only rules alone are not", () => {
    for (const a of SEATBELT_ACTIONS) expect(seatbeltActive("all", list([a])), a).toBe(true);
    expect(seatbeltActive("all", list(["send_outside", "spend_over"]))).toBe(false);
    expect(SEATBELT_ACTIONS).toEqual(["push_main", "deploy", "delete"]);
  });
  it("it only applies to All mode: ask mode already has the gate everywhere", () => {
    expect(seatbeltActive("ask", list(ALL))).toBe(false);
    expect(seatbeltActive("machine", list(ALL))).toBe(false);
  });
});

describe("an individual with the list off keeps today's launch", () => {
  it("no list, an empty list, an unreadable payload, or an older relay: no gate", () => {
    expect(seatbeltActive("all", undefined)).toBe(false);
    expect(seatbeltActive("all", null)).toBe(false);
    expect(seatbeltActive("all", list([]))).toBe(false);
    expect(seatbeltActive("all", "{not json")).toBe(false);
    expect(seatbeltActive("all", { actions: "delete" })).toBe(false);
    expect(claudeApprovalArgs("all", null)).toEqual(["--dangerously-skip-permissions"]);
    expect(claudeApprovalArgs("all", GATE)).toEqual(["--dangerously-skip-permissions"]);
  });
  it("the usual All-mode flags are what effectiveApprovals yields for, with no gate", () => {
    expect(effectiveApprovals("all", "all")).toBe("all");
    expect(claudeApprovalArgs(effectiveApprovals("all", "all"), null)).toEqual(["--dangerously-skip-permissions"]);
  });
});

describe("the launch flags", () => {
  it("seatbelt: the gate, and no skip flag", () => {
    expect(claudeApprovalArgs("all", GATE, true)).toEqual(ASK);
    expect(claudeApprovalArgs("all", GATE, true)).not.toContain("--dangerously-skip-permissions");
  });
  it("without a gate config the seatbelt passes no flag at all (the caller then does not start)", () => {
    expect(claudeApprovalArgs("all", null, true)).toEqual([]);
    expect(claudeApprovalArgs("all", null, true)).toEqual([]);
  });
  it("ask and machine are unchanged", () => {
    expect(claudeApprovalArgs("ask", GATE)).toEqual(ASK);
    expect(claudeApprovalArgs("ask", null)).toEqual([]);
    expect(claudeApprovalArgs("machine", GATE)).toEqual([]);
  });
  it("Codex is not covered", () => {
    expect(codexApprovalArgs("all")).toEqual(["--dangerously-bypass-approvals-and-sandbox"]);
    expect(codexApprovalArgs("ask")).toEqual(["--sandbox", "read-only"]);
    expect(codexApprovalArgs("machine")).toEqual([]);
  });
});
