/** Block N02: a room turn keeps its session between turns, runs one at a time per session, and says when the session is gone. */
import { describe, expect, it } from "vitest";
import { inOrder, resumeLost, roomSessionOf } from "../roomTurns.js";

describe("the session a task names", () => {
  it("reads a room session and whether it starts afresh; anything else runs as a one-shot", () => {
    expect(roomSessionOf({ roomSession: { conversationId: "room:r1:agent:a1", fresh: true } })).toEqual({ conversationId: "room:r1:agent:a1", fresh: true });
    expect(roomSessionOf({ roomSession: { conversationId: "room:r1:agent:a1" } })).toEqual({ conversationId: "room:r1:agent:a1", fresh: false });
    for (const bad of [undefined, null, {}, { roomSession: "x" }, { roomSession: { conversationId: "oneshot:1" } }, { roomSession: { conversationId: "room:../../etc" } }, { roomSession: { conversationId: "room:" + "a".repeat(400) } }, { roomSession: { conversationId: 5 } }]) {
      expect(roomSessionOf(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("a lost session", () => {
  it("is recognised from what the tools say, and an ordinary failure is not one", () => {
    expect(resumeLost("No conversation found with session ID: abc")).toBe(true);
    expect(resumeLost("error: session 12 not found")).toBe(true);
    expect(resumeLost("could not resume the thread")).toBe(true);
    expect(resumeLost("rate limit reached")).toBe(false);
    expect(resumeLost("the agent timed out")).toBe(false);
    expect(resumeLost(undefined)).toBe(false);
    expect(resumeLost("")).toBe(false);
  });
});

describe("one turn at a time per session", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("two quick turns of one session run one after the other; another session runs beside them", async () => {
    const log: string[] = [];
    const turn = (name: string, ms: number) => async () => { log.push(`${name} start`); await sleep(ms); log.push(`${name} end`); return name; };
    const [a, b, c] = await Promise.all([inOrder("s1", turn("a", 30)), inOrder("s1", turn("b", 5)), inOrder("s2", turn("c", 5))]);
    expect([a, b, c]).toEqual(["a", "b", "c"]);
    expect(log.indexOf("a end")).toBeLessThan(log.indexOf("b start"));
    expect(log.indexOf("c start")).toBeLessThan(log.indexOf("a end")); // s2 did not wait for s1
  });

  it("a turn that throws does not block the next one, and its error reaches its own caller", async () => {
    const first = inOrder("s3", async () => { throw new Error("boom"); });
    const second = inOrder("s3", async () => "fine");
    await expect(first).rejects.toThrow("boom");
    expect(await second).toBe("fine");
  });
});
