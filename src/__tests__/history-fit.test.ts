import { describe, expect, it } from "vitest";
import { HISTORY_PUSH_MAX_MESSAGES, fitHistoryBody } from "../historyPush.js";

type Conv = { sessionName: string; messages: any[]; truncated?: boolean };

const msg = (i: number) => ({ role: i % 2 ? "assistant" : "user", text: `message ${i}`, ts: i });
const MB = 1024 * 1024;

describe("fitHistoryBody (v4 T01)", () => {
  it("keeps the newest 200 messages of a 10,000-message conversation, flags it, and stays small", () => {
    const body = fitHistoryBody([{ sessionName: "big", messages: Array.from({ length: 10_000 }, (_, i) => msg(i)) }], 1.5 * MB);
    expect(body.length).toBeLessThan(5 * MB);
    const { history } = JSON.parse(body);
    expect(history).toHaveLength(1);
    expect(history[0].messages).toHaveLength(HISTORY_PUSH_MAX_MESSAGES);
    expect(history[0].messages[0].text).toBe(`message ${10_000 - HISTORY_PUSH_MAX_MESSAGES}`); // oldest kept
    expect(history[0].messages.at(-1).text).toBe("message 9999"); // newest kept
    expect(history[0].truncated).toBe(true);
  });

  it("sends a short conversation unchanged, without a truncated flag", () => {
    const messages = Array.from({ length: 12 }, (_, i) => msg(i));
    const body = fitHistoryBody([{ sessionName: "small", messages }], 1.5 * MB);
    const { history } = JSON.parse(body);
    expect(history[0].messages).toEqual(messages);
    expect(history[0].truncated).toBeUndefined();
  });

  it("drops a single oversized message and keeps the rest", () => {
    const messages = [msg(1), { role: "user", text: "x".repeat(260_000), ts: 2 }, msg(3)];
    const { history } = JSON.parse(fitHistoryBody([{ sessionName: "s", messages }], 1.5 * MB));
    expect(history[0].messages).toHaveLength(2);
    expect(history[0].messages.at(-1).text).toBe("message 3");
    expect(history[0].truncated).toBe(true);
  });

  it("shrinks oldest-first across conversations until the body fits, and only flags the ones it cut", () => {
    // 30 conversations × 200 messages of ~1 KB each ≈ 6 MB; limit 1.5 MB.
    const history: Conv[] = Array.from({ length: 30 }, (_, c) => ({
      sessionName: `c${c}`,
      messages: Array.from({ length: 200 }, (_, i) => ({ role: "user", text: `${c}:${i}:` + "y".repeat(1000), ts: i })),
    }));
    const max = 1.5 * MB;
    const body = fitHistoryBody(history, max);
    expect(body.length).toBeLessThanOrEqual(max);
    const out: Conv[] = JSON.parse(body).history;
    expect(out).toHaveLength(30);
    const cut = out.filter((h) => h.truncated).length;
    expect(cut).toBeGreaterThan(0);
    for (const h of out) {
      expect(h.messages.length).toBeLessThanOrEqual(200);
      // the newest message of every conversation survives (text is "<n>:<index>:…" for session "c<n>")
      expect(h.messages.at(-1).text.startsWith(h.sessionName.slice(1) + ":199")).toBe(true);
      if (h.messages.length < 200) expect(h.truncated).toBe(true);
    }
  });
});
