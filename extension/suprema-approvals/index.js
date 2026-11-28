/**
 * suprema-approvals — pi extension the Suprema bridge loads for its own
 * headless turns (`pi -p -e <this folder>`) when the user's Approvals setting
 * is "Ask". Asks in the Suprema app before a tool call that changes something.
 *
 * Active only when the bridge started the turn (three SUPREMA_GATE_*
 * variables); a person loading it by hand gets no behaviour at all.
 * The gate itself lives in apps/bridge/gate.mjs, shared with Claude Code's gate.
 */
import { createGate, needsApproval } from "../../gate.mjs";

export default function (pi) {
  const task = process.env.SUPREMA_GATE_TASK;
  const relay = process.env.SUPREMA_GATE_RELAY;
  if (!task || !relay) return;
  let headers = {};
  try { headers = JSON.parse(process.env.SUPREMA_GATE_AUTH || "{}"); } catch { headers = {}; }
  const gate = createGate({ relayUrl: relay, taskId: task, headers, log: (m) => console.error(`[suprema-approvals] ${m}`) });

  pi.on("tool_call", async (event) => {
    const hints = pi.getAllTools().find((t) => t.name === event.toolName)?.annotations;
    if (!needsApproval(event.toolName, hints)) return;
    const r = await gate(event.toolName, event.input);
    if (r.ok) return;
    return { block: true, reason: r.reason || `${event.toolName} was not approved by the user` };
  });
}
