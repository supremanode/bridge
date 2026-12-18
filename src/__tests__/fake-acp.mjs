/**
 * A small ACP server for the bridge's tests (v4 T22): JSON-RPC 2.0, one
 * message a line, over stdio.
 *
 * What it does with a prompt:
 *   - plain text        → "Hello", then " session <id> env <FAKE_ACP_MARKER> cwd <cwd>"
 *   - contains "[ask]"  → first asks permission to write x.txt, then adds
 *                         " (<the option it was given>)"
 *   - contains "[crash]"  → exits with code 3
 *   - contains "[silent]" → ends its turn without a reply
 *   - contains "[cancel]" → ends with stopReason "cancelled"
 *   - contains "[hang]"   → never answers
 * "session/resume" knows every session except "s-gone".
 */
import { createInterface } from "node:readline";

const input = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

let count = 0;
let current = null;
/** What to do once the permission request is answered. */
let afterPermission = null;

function update(u) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: current, update: u } });
}

function prompt(id, params) {
  const text = (params.prompt ?? []).map((p) => p.text ?? "").join("");
  if (text.includes("[crash]")) process.exit(3);
  if (text.includes("[hang]")) return;
  if (text.includes("[silent]")) return reply(id, { stopReason: "end_turn" });

  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
  const finish = (extra) => {
    update({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Wrote a file",
      content: { type: "content", content: { type: "text", text: "x.txt" } },
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: extra } });
    const env = process.env.FAKE_ACP_MARKER ?? "-";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: ` session ${params.sessionId} env ${env} cwd ${process.cwd()}` } });
    reply(id, { stopReason: text.includes("[cancel]") ? "cancelled" : "end_turn" });
  };
  if (text.includes("[ask]")) {
    send({
      jsonrpc: "2.0",
      id: "req-1",
      method: "session/request_permission",
      params: {
        sessionId: current,
        toolCall: {
          toolCallId: "t1",
          title: "Write file",
          rawInput: { path: "x.txt" },
          content: { type: "content", content: { type: "text", text: "Write file: x.txt" } },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    afterPermission = (outcome) => finish(` (${outcome})`);
    return;
  }
  finish("");
}

input.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") return reply(id, { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "0.0.1" } });
  if (method === "session/new") {
    current = `s-${++count}`;
    return reply(id, { sessionId: current });
  }
  if (method === "session/resume") {
    if (params.sessionId === "s-gone") return fail(id, -32602, "session not found");
    current = params.sessionId;
    return reply(id, { sessionId: current });
  }
  if (method === "session/prompt") return prompt(id, params);
  if (method) return fail(id, -32601, `this agent does not support ${method}`);
  // A response to a request of ours.
  if (id === "req-1" && afterPermission) {
    const outcome = msg.result?.outcome?.optionId ?? "cancelled";
    afterPermission(outcome);
    afterPermission = null;
  }
});
