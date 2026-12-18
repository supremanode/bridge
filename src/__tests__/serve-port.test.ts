/**
 * Block B03: `__serve_port__`, the bridge's part of "Tailscale only" previews.
 * The relay asks it as one uncounted task; the bridge checks the port once more
 * and hands it to tailscale serve (the same server the recipes' whole apps use).
 */
import { describe, expect, it, vi } from "vitest";
import { runRecipe, servePort } from "../recipes.js";
import type { TailnetServe } from "../tailnetServe.js";
import { previewPortOf } from "../tunnel.js";

const SERVED = { ok: true as const, url: "https://box.tail1234.ts.net:13000/", command: ["tailscale", "serve", "--bg", "--https=13000", "http://127.0.0.1:3000"] };

/** The tailnet server, played by hand: it answers what it is told to. */
function fakeServe(answer: unknown = SERVED) {
  const serve = vi.fn(async (_port: number) => answer as Awaited<ReturnType<TailnetServe["serve"]>>);
  const tailnetServe: TailnetServe = { serve, release: async () => undefined, stopAll: async () => undefined, stopAllSync() {}, served: () => [] };
  return { serve, tailnetServe };
}

/** The rule the bridge gives it in index.ts: the port must be one a preview may use on this machine. */
const allowed = (port: number) => previewPortOf(`preview:${port}`, [9765]) !== null;

describe("__serve_port__ (Block B03)", () => {
  it("serves the port it is asked for, and answers the link", async () => {
    const { serve, tailnetServe } = fakeServe();
    const answer = await runRecipe("__preview__", "__serve_port__", { port: 3000 }, { serve: tailnetServe, allowed });
    expect(serve.mock.calls).toEqual([[3000]]);
    expect(answer).toEqual({ ok: true, result: SERVED, ms: expect.any(Number) });
  });

  it("has no recipe: a name that is not one is not looked up", async () => {
    const { tailnetServe } = fakeServe();
    const answer = await runRecipe("", "__serve_port__", { port: 3000 }, { serve: tailnetServe, allowed, home: "/nowhere" });
    expect(answer.ok).toBe(true);
    // The same call under the old rule says so.
    expect(await runRecipe("", "status", undefined, { home: "/nowhere" })).toMatchObject({ ok: false, error: "unknown recipe " });
  });

  it("refuses a port a preview may not use on this machine, before anything is served", async () => {
    for (const port of [5432, 3306, 6379, 27017, 9765, 1023, 80, 70000]) {
      const { serve, tailnetServe } = fakeServe();
      const answer = await runRecipe("__preview__", "__serve_port__", { port }, { serve: tailnetServe, allowed });
      expect(answer).toMatchObject({ ok: false, error: "that port is not for previews on this machine" });
      expect(serve).not.toHaveBeenCalled();
    }
  });

  it("refuses values that do not name a port", async () => {
    for (const values of [undefined, {}, { port: "3000" }, { port: 3000.5 }, null]) {
      const { serve, tailnetServe } = fakeServe();
      const answer = await servePort(values, { serve: tailnetServe, allowed });
      expect(answer.ok).toBe(false);
      expect(serve).not.toHaveBeenCalled();
    }
  });

  it("refuses everything when the bridge was given no rule, or no tailnet server", async () => {
    const { serve, tailnetServe } = fakeServe();
    expect(await servePort({ port: 3000 }, { serve: tailnetServe })).toMatchObject({ ok: false, error: "that port is not for previews on this machine" });
    expect(await servePort({ port: 3000 }, { allowed })).toMatchObject({ ok: false, error: "this machine cannot serve previews over a tailnet" });
    expect(serve).not.toHaveBeenCalled();
  });

  it("answers the tailnet server's own reason when it cannot serve", async () => {
    const { tailnetServe } = fakeServe({ ok: false, error: "tailscale is not logged in" });
    expect(await runRecipe("__preview__", "__serve_port__", { port: 3000 }, { serve: tailnetServe, allowed })).toMatchObject({ ok: false, error: "tailscale is not logged in" });
  });
});
