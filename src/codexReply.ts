/**
 * Turn the output of `codex exec --json` into a reply.
 *
 * codex-cli prints one JSON object per line. Seen with codex-cli 0.167:
 *   {"type":"thread.started","thread_id":"..."}
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"DONE"}}
 *   {"type":"item.completed","item":{"id":"item_0","type":"error","message":"..."}}
 *   {"type":"error","message":"..."}
 *   {"type":"turn.completed","usage":{"input_tokens":123,"output_tokens":45}}
 *   {"type":"turn.failed","error":{"message":"..."}}
 * Older builds wrapped the same in {"msg":{"type":"agent_message","message":"..."}}.
 *
 * Pure function, so the tests run it without codex.
 */
export interface CodexReply {
  answer: string;
  usage?: { inputTokens: number; outputTokens: number };
  sessionId?: string;
  error?: string;
}

export function parseCodexJson(stdout: string): CodexReply {
  let answer = "";
  let error = "";
  let sessionId: string | undefined;
  let usage: CodexReply["usage"];

  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    const inner = msg.msg && typeof msg.msg === "object" ? msg.msg : {};
    const type = msg.type ?? inner.type;
    const item = msg.item ?? {};

    if (type === "thread.started" || type === "session_configured") {
      sessionId = msg.thread_id ?? msg.session_id ?? inner.session_id ?? sessionId;
    }
    if (type === "item.completed" && item.type === "agent_message") answer = item.text ?? item.message ?? answer;
    if (type === "item.completed" && item.type === "error") error = item.message ?? error;
    if (type === "agent_message") answer = inner.message ?? msg.message ?? answer; // older builds
    if (type === "error") error = msg.message ?? inner.message ?? error;
    if (type === "turn.failed") error = msg.error?.message ?? inner.error?.message ?? error;
    if (type === "turn.completed" && msg.usage) {
      usage = { inputTokens: msg.usage.input_tokens ?? 0, outputTokens: msg.usage.output_tokens ?? 0 };
    }
  }
  return { answer: answer.trim(), usage, sessionId, error: error.trim() || undefined };
}

/** The line of codex's stderr worth showing, or undefined. Prefers plain lines over codex's own timestamped ERROR log lines. */
export function codexStderrLine(stderr: string): string | undefined {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const plain = lines.filter((l) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(l));
  return (plain.length ? plain : lines).at(-1);
}

/** Why codex answered nothing, in words the user can act on. */
export function codexFailure(parsed: CodexReply, stderr: string, code: number | null): string | undefined {
  if (parsed.answer) return undefined;
  const raw = parsed.error || codexStderrLine(stderr);
  if (raw && /401 Unauthorized/.test(raw)) return "Codex is not signed in on the bridge machine (run \"codex login\" there).";
  if (raw) return raw.length > 400 ? raw.slice(0, 400) + "..." : raw;
  if (code === null) return "Codex ran out of time before it answered.";
  return `Codex exited with code ${code} without an answer.`;
}
