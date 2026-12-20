/** My Apps P03: a port card's status dot comes from a TCP check that runs in the background, at most every 30 s. */
import { afterAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { createPortWatcher, tcpCheck } from "../portUp.js";

const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); });
const listen = () => new Promise<number>((ok) => { const s = createServer(); servers.push(s); s.listen(0, "127.0.0.1", () => ok((s.address() as { port: number }).port)); });

describe("port check (My Apps P03)", () => {
  it("a listening port reads up and a closed port reads down", async () => {
    const port = await listen();
    expect(await tcpCheck(port)).toBe(true);
    const closed = await listen();
    servers.pop()!.close();
    expect(await tcpCheck(closed)).toBe(false);
  });

  it("never checks a port more often than every 30 s, and never waits for the check", async () => {
    let calls = 0;
    let t = 1_000;
    const w = createPortWatcher({ check: async () => { calls++; return true; }, now: () => t });
    w.touch([8188]);
    expect(w.get(8188)).toBeUndefined(); // the first answer is not there yet: the header does not wait
    await Promise.resolve();
    expect(w.get(8188)).toBe(true);
    t += 29_000; w.touch([8188]);
    expect(calls).toBe(1);
    t += 2_000; w.touch([8188]);
    expect(calls).toBe(2);
  });

  it("a check that throws reads down", async () => {
    const w = createPortWatcher({ check: async () => { throw new Error("x"); } });
    w.touch([1]);
    await new Promise((r) => setTimeout(r, 5));
    expect(w.get(1)).toBe(false);
  });
});
