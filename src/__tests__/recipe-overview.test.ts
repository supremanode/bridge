/**
 * Widgets v2, W04: what the bridge says about its recipes in the poll header.
 *
 * The header carries the count and one short line a recipe. Whether each app
 * is running is looked at once a minute, never on every poll.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STATUS_BUDGET_BYTES, fitRecipeList, recipeDirs, recipeOverview, resetReachability, resetRecipeCache,
  setReachabilityFetcher, refreshReachability,
} from "../recipes.js";
import type { WidgetRecipe } from "../widgetRecipe.js";

let home: string;
let dirs: { local: string; catalog: string };
/** No shipped examples in these tests: they would be asked in the background. */
const empty = mkdtempSync(join(tmpdir(), "suprema-empty-"));
let livePort: number;
let deadPort: number;
let server: http.Server;
const realFetch = globalThis.fetch;

const LIVE: WidgetRecipe = {
  schema: 1, id: "live", name: "Live app", homepage: "https://example.com", maintainer: "Suprema Node", port: 0,
  detect: { path: "/api/version", expectJsonKey: "version" },
  fullApp: { path: "/" },
  actions: [
    { id: "ask", label: "Ask", quick: true, fields: [], request: { method: "GET", path: "/api/version" }, result: { type: "text" } },
    { id: "list", label: "List", fields: [{ key: "x", label: "X", type: "text" }], request: { method: "GET", path: "/api/version" }, result: { type: "text" } },
  ],
};
const DEAD: WidgetRecipe = { ...LIVE, id: "dead", name: "Dead app", port: 0, fullApp: undefined, actions: [] };

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "suprema-overview-"));
  dirs = recipeDirs(home);
  resetRecipeCache();
  resetReachability();
  setReachabilityFetcher(realFetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mkdirSync(dirs.local, { recursive: true });

  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: "1.2.3" }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  livePort = (server.address() as AddressInfo).port;
  const probe = http.createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  deadPort = (probe.address() as AddressInfo).port;
  await new Promise((ok) => probe.close(ok));

  writeFileSync(join(dirs.local, "a-live.json"), JSON.stringify({ ...LIVE, port: livePort }));
  writeFileSync(join(dirs.local, "b-dead.json"), JSON.stringify({ ...DEAD, port: deadPort }));
  writeFileSync(join(dirs.local, "c-broken.json"), "{ nope");
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  rmSync(home, { recursive: true, force: true });
  setReachabilityFetcher(realFetch);
  vi.restoreAllMocks();
});

describe("recipeOverview", () => {
  it("gives the count and one short line a recipe, without the recipe itself", async () => {
    await refreshReachability({ home });
    const o = recipeOverview({ home, bundledDir: empty });
    expect(o.count).toBe(2);
    expect(o.truncated).toBe(false);
    expect(o.list.map((l) => l.id)).toEqual(["live", "dead"]);
    const line = o.list[0] as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(["actions", "hasFullApp", "hash", "id", "name", "port", "reachable", "trust"]);
    expect(line).toMatchObject({ id: "live", name: "Live app", trust: "yours", port: livePort, reachable: true, hasFullApp: true });
    expect(line.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(line.actions).toEqual([{ id: "ask", label: "Ask", quick: true }, { id: "list", label: "List", quick: false }]);
    // The parts that make a call are not in the header.
    expect(JSON.stringify(o.list)).not.toMatch(/fields|request|detect|basePath/);
  });

  it("tells a running app from one that is not running", async () => {
    await refreshReachability({ home });
    const o = recipeOverview({ home, bundledDir: empty });
    expect((o.list[0] as { reachable: boolean }).reachable).toBe(true);
    expect((o.list[1] as { reachable: boolean }).reachable).toBe(false);
    expect((o.list[1] as { hasFullApp: boolean }).hasFullApp).toBe(false);
  });

  it("says not running until the first look, and looks at a new recipe in the background once", async () => {
    const spy = vi.fn(realFetch);
    setReachabilityFetcher(spy as typeof fetch);
    expect((recipeOverview({ home, bundledDir: empty }).list[0] as { reachable: boolean }).reachable).toBe(false);
    // The header did not wait; the look happens right after it.
    await new Promise((ok) => setTimeout(ok, 400));
    expect((recipeOverview({ home, bundledDir: empty }).list[0] as { reachable: boolean }).reachable).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2); // one detect call for each recipe, nothing more
    recipeOverview({ home, bundledDir: empty });
    recipeOverview({ home, bundledDir: empty });
    expect(spy).toHaveBeenCalledTimes(2); // a poll does not look again
  });

  it("looks again on request and forgets a recipe that is gone", async () => {
    await refreshReachability({ home });
    expect(recipeOverview({ home, bundledDir: empty }).count).toBe(2);
    rmSync(join(dirs.local, "a-live.json"));
    await refreshReachability({ home });
    const o = recipeOverview({ home, bundledDir: empty });
    expect(o.count).toBe(1);
    expect((o.list[0] as { id: string }).id).toBe("dead");
  });

  it("does not start a second round while one is running", async () => {
    const spy = vi.fn(realFetch);
    setReachabilityFetcher(spy as typeof fetch);
    await Promise.all([refreshReachability({ home }), refreshReachability({ home }), refreshReachability({ home })]);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe("fitRecipeList", () => {
  const line = (i: number): Record<string, unknown> => ({
    id: `recipe-number-${i}`, name: `A rather long application name number ${i}`, trust: "community", hash: "a".repeat(64), port: 8188, reachable: true, hasFullApp: true,
    actions: Array.from({ length: 12 }, (_, k) => ({ id: `action-number-${k}`, label: `Do the thing number ${k}`, quick: k < 4 })),
  });

  it("leaves a status that fits alone", () => {
    const status = { hostname: "mac", recipes: 2, recipeList: [line(1), line(2)], recipeListTruncated: undefined };
    expect(fitRecipeList(status)).toBe(status);
  });

  it("drops the end of the list until the header fits, and says so", () => {
    const status = { hostname: "mac", recipes: 20, recipeList: Array.from({ length: 20 }, (_, i) => line(i)) };
    const fitted = fitRecipeList(status);
    expect(fitted.recipes).toBe(20); // the count stays true
    expect(fitted.recipeList.length).toBeLessThan(20);
    expect(fitted.recipeList.length).toBeGreaterThan(0);
    expect(fitted.recipeListTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(STATUS_BUDGET_BYTES);
    expect(fitted.recipeList[0]).toEqual(status.recipeList[0]); // the first ones stay
    expect(status.recipeList.length).toBe(20); // the caller's object is not touched
    const base64 = Buffer.from(JSON.stringify(fitted)).toString("base64");
    expect(base64.length).toBeLessThan(8_000);
  });
});
