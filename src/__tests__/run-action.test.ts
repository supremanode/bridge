/**
 * Widgets v2, W03: one action of a recipe is one call to 127.0.0.1.
 *
 * Every case talks to an http server started in this file, so nothing leaves
 * the process.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pickPath, probeRecipe, runAction, runRecipe, type ActionOutcome } from "../recipes.js";
import type { WidgetRecipe } from "../widgetRecipe.js";

let server: http.Server;
let port: number;
/** A port where nothing listens: opened and closed before the tests. */
let deadPort: number;
const seen: Array<{ method: string; url: string; body: string }> = [];

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

beforeAll(async () => {
  const probe = http.createServer();
  await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
  deadPort = (probe.address() as AddressInfo).port;
  await new Promise((ok) => probe.close(ok));

  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
    req.on("end", () => {
      seen.push({ method: String(req.method), url: String(req.url), body });
      const path = String(req.url).split("?")[0];
      if (path.startsWith("/api/tags")) { json(res, { models: [{ name: "llama" }, { name: "qwen" }] }); return; }
      if (path === "/api/generate") { json(res, { echo: body ? JSON.parse(body) : null }); return; }
      if (path === "/api/version") { json(res, { version: "1.2.3" }); return; }
      if (path === "/opts") { json(res, { data: [{ id: "a" }, { id: "b" }, { id: 3 }] }); return; }
      if (path === "/redirect") { res.writeHead(302, { location: "http://example.com/" }); res.end(); return; }
      if (path === "/big") { res.writeHead(200, { "content-type": "text/plain" }); res.end("x".repeat(6 * 1024 * 1024)); return; }
      if (path === "/slow") { setTimeout(() => { if (!res.writableEnded) res.end("late"); }, 5_000); return; }
      if (path === "/img") { res.writeHead(200, { "content-type": "image/png" }); res.end(PNG); return; }
      if (path === "/dl") { res.writeHead(200, { "content-type": "text/plain", "content-disposition": 'attachment; filename="report.txt"' }); res.end("hello"); return; }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

function json(res: http.ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function recipe(overrides: Partial<WidgetRecipe> = {}, actions?: WidgetRecipe["actions"]): WidgetRecipe {
  return {
    schema: 1, id: "test", name: "Test", homepage: "https://example.com", maintainer: "Suprema Node", port,
    detect: { path: "/api/version", expectJsonKey: "version" },
    actions: actions ?? [
      {
        id: "models", label: "Models", fields: [
          { key: "model", label: "Model", type: "text" },
          { key: "note", label: "Note", type: "text" },
        ],
        request: { method: "GET", path: "/api/tags/{{model}}", query: { x: "{{note}}" } },
        result: { type: "table", from: "models[].name" },
      },
      {
        id: "ask", label: "Ask", fields: [
          { key: "prompt", label: "Prompt", type: "text", required: true },
          { key: "n", label: "How many", type: "number" },
          { key: "stream", label: "Stream", type: "toggle" },
        ],
        request: {
          method: "POST", path: "/api/generate",
          body: { prompt: "{{prompt}}", n: "{{n}}", options: { stream: "{{stream}}", text: "built from {{prompt}}" }, list: ["{{prompt}}"] },
        },
        result: { type: "text", from: "echo.prompt" },
      },
    ],
    ...overrides,
  };
}

const hits = () => seen.length;

/** The reason of a refusal; fails the test when the call went through. */
function errorOf(r: ActionOutcome): string {
  if (r.ok) throw new Error("expected a refusal, got " + JSON.stringify(r.result));
  return r.error;
}

describe("runAction", () => {
  it("fills the path and the query with encoded values and picks the result", async () => {
    const before = hits();
    const r = await runAction(recipe(), "models", { model: "llama two", note: "a&b c" });
    expect(r.ok).toBe(true);
    expect(r.result).toEqual(["llama", "qwen"]);
    expect(typeof r.ms).toBe("number");
    expect(seen[before]).toMatchObject({ method: "GET", url: "/api/tags/llama%20two?x=a%26b%20c" });
  });

  it("sends the body as JSON: a lone placeholder keeps the value's type, a value inside text is inserted as text", async () => {
    const before = hits();
    const r = await runAction(recipe(), "ask", { prompt: "hello there", n: "3", stream: "true" });
    expect(r.ok).toBe(true);
    expect(r.result).toBe("hello there");
    expect(JSON.parse(seen[before].body)).toEqual({
      prompt: "hello there", n: 3, options: { stream: true, text: "built from hello there" }, list: ["hello there"],
    });
    expect(seen[before].method).toBe("POST");
  });

  it("leaves out an optional value that was not given", async () => {
    const before = hits();
    const r = await runAction(recipe(), "ask", { prompt: "hi" });
    expect(r.ok).toBe(true);
    expect(JSON.parse(seen[before].body)).toEqual({ prompt: "hi", n: "", options: { stream: "", text: "built from hi" }, list: ["hi"] });
  });

  it("refuses a redirect instead of following it", async () => {
    const r = await runAction(recipe({}, [
      { id: "go", label: "Go", fields: [], request: { method: "GET", path: "/redirect" }, result: { type: "text" } },
    ]), "go");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toMatch(/redirect refused \(302\)/);
  });

  it("refuses a path that carries an address, before any call is made", async () => {
    const before = hits();
    const r = await runAction(recipe({}, [
      { id: "go", label: "Go", fields: [], request: { method: "GET", path: "/proxy/@evil.com/x" }, result: { type: "text" } },
    ]), "go");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toMatch(/path is not allowed/);
    expect(hits()).toBe(before);
  });

  it("refuses a placeholder that names no field, before any call is made", async () => {
    const before = hits();
    const r = await runAction(recipe({}, [
      { id: "go", label: "Go", fields: [], request: { method: "GET", path: "/api/tags/{{model}}" }, result: { type: "text" } },
    ]), "go");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toMatch(/names no field/);
    expect(hits()).toBe(before);
  });

  it("refuses a value for a field the action does not declare", async () => {
    const before = hits();
    const r = await runAction(recipe(), "models", { model: "llama", host: "evil.com" });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("values.host: not a field of this action");
    expect(hits()).toBe(before);
  });

  it("refuses a missing required field and a wrong type", async () => {
    expect(errorOf(await runAction(recipe(), "ask", {}))).toBe("field prompt is required");
    expect(errorOf(await runAction(recipe(), "ask", { prompt: "x", n: "three" }))).toBe("field n: a number is required");
    expect(errorOf(await runAction(recipe(), "ask", { prompt: "x", stream: "yes" }))).toBe("field stream: true or false is required");
  });

  it("refuses a value over 100 KB and a value that is not an object", async () => {
    expect(errorOf(await runAction(recipe(), "ask", { prompt: "x".repeat(100 * 1024 + 1) }))).toBe("field prompt: over 100 KB");
    expect(errorOf(await runAction(recipe(), "ask", ["x"]))).toBe("values: an object keyed by field name is required");
  });

  it("sends a hostile value as text on its own machine, not as an address", async () => {
    const before = hits();
    const r = await runAction(recipe(), "models", { model: "../../@evil.com:8080/", note: "http://evil.com/" });
    expect(r.ok).toBe(true);
    expect(seen[before].url).toBe("/api/tags/..%2F..%2F%40evil.com%3A8080%2F?x=http%3A%2F%2Fevil.com%2F");
  });

  it("stops at the 5 MB response cap", async () => {
    const r = await runAction(recipe({}, [
      { id: "big", label: "Big", fields: [], request: { method: "GET", path: "/big" }, result: { type: "text" } },
    ]), "big");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("response over 5 MB");
  });

  it("gives up at the action's timeout", async () => {
    const r = await runAction(recipe({}, [
      { id: "slow", label: "Slow", fields: [], request: { method: "GET", path: "/slow" }, result: { type: "text" }, timeoutS: 1 },
    ]), "slow");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("timed out after 1 s");
    expect(r.ms).toBeGreaterThanOrEqual(900);
    expect(r.ms).toBeLessThan(4_000);
  }, 15_000);

  it("reports a connection that nothing answers", async () => {
    const r = await runAction(recipe({ port: deadPort }), "models", { model: "x" });
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toMatch(/the app did not answer/);
  });

  it("returns an image as base64 with its mime type", async () => {
    const r = await runAction(recipe({}, [
      { id: "pic", label: "Picture", fields: [], request: { method: "GET", path: "/img" }, result: { type: "image" } },
    ]), "pic");
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ base64: PNG.toString("base64"), mime: "image/png" });
  });

  it("returns a file with its name, and the whole JSON answer when no path is given", async () => {
    const dl = await runAction(recipe({}, [
      { id: "dl", label: "Download", fields: [], request: { method: "GET", path: "/dl" }, result: { type: "file" } },
    ]), "dl");
    expect(dl.result).toEqual({ mime: "text/plain", size: 5, name: "report.txt", tooLarge: false, base64: Buffer.from("hello").toString("base64") });
    const whole = await runAction(recipe({}, [
      { id: "v", label: "Version", fields: [], request: { method: "GET", path: "/api/version" }, result: { type: "text" } },
    ]), "v");
    expect(whole.result).toBe(JSON.stringify({ version: "1.2.3" }, null, 2));
  });

  it("says so when the result path leads nowhere", async () => {
    const r = await runAction(recipe({}, [
      { id: "v", label: "Version", fields: [], request: { method: "GET", path: "/api/version" }, result: { type: "text", from: "nope.deeper" } },
    ]), "v");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("nothing at nope.deeper");
  });

  it("does not know an action that is not in the recipe", async () => {
    const r = await runAction(recipe(), "nope");
    expect(r.ok).toBe(false);
    expect(errorOf(r)).toBe("unknown action nope");
  });
});

describe("pseudo-actions", () => {
  it("status calls detect and reports whether the app is running", async () => {
    const up = await runAction(recipe(), "status");
    expect(up.ok).toBe(true);
    expect(up.result).toEqual({ reachable: true, status: 200 });
    const down = await runAction(recipe({ port: deadPort }), "status");
    expect(down.ok).toBe(true);
    expect(down.result).toEqual({ reachable: false });
  });

  it("status follows a changed detect path and expected status", async () => {
    expect(await probeRecipe(recipe({ detect: { path: "/api/tags", expectStatus: 200, expectJsonKey: "models" } }))).toEqual({ reachable: true, status: 200 });
    expect(await probeRecipe(recipe({ detect: { path: "/api/tags", expectStatus: 204 } }))).toEqual({ reachable: false, status: 200 });
    expect(await probeRecipe(recipe({ detect: { path: "/redirect" } }))).toEqual({ reachable: false, status: 302 });
  });

  it("__describe__ returns the whole recipe and makes no call", async () => {
    const before = hits();
    const r = await runAction(recipe(), "__describe__");
    expect(r.ok).toBe(true);
    expect((r.result as WidgetRecipe).id).toBe("test");
    expect(hits()).toBe(before);
  });

  it("__options__ fetches the choices of a select field", async () => {
    const select = recipe({}, [
      {
        id: "pick", label: "Pick", fields: [
          { key: "which", label: "Which", type: "select", optionsFrom: { path: "/opts", pick: "data[].id" } },
        ],
        request: { method: "GET", path: "/api/tags" }, result: { type: "text" },
      },
    ]);
    const r = await runAction(select, "__options__", { action: "pick", field: "which" });
    expect(r.ok).toBe(true);
    expect(r.result).toEqual(["a", "b", "3"]);
    expect((await runAction(select, "__options__", { action: "pick", field: "nope" })).ok).toBe(false);
  });

  it("runRecipe finds a loaded recipe and refuses one it does not have", async () => {
    const none = await runRecipe("nope", "status", undefined, { home: "/nonexistent-home-for-the-test", bundledDir: "/nonexistent-bundled-dir-for-the-test" });
    expect(none.ok).toBe(false);
    expect(errorOf(none)).toBe("unknown recipe nope");
  });
});

describe("pickPath", () => {
  const root = { a: { b: [{ c: 1 }, { c: 2 }] }, d: [{ e: "x" }, { e: "y" }], n: null, s: "text" };

  it("walks objects, every element of an array, and one element", () => {
    expect(pickPath(root, "a.b")).toEqual([{ c: 1 }, { c: 2 }]);
    expect(pickPath(root, "a.b[].c")).toEqual([1, 2]);
    expect(pickPath(root, "a.b[1].c")).toBe(2);
    expect(pickPath(root, "d[].e")).toEqual(["x", "y"]);
    expect(pickPath(root, "s")).toBe("text");
    expect(pickPath(root, "n")).toBeNull();
  });

  it("returns undefined for a missing step", () => {
    expect(pickPath(root, "a.x")).toBeUndefined();
    expect(pickPath(root, "a.b[9].c")).toBeUndefined();
    expect(pickPath(root, "a.b[].c.deeper")).toBeUndefined();
    expect(pickPath(root, "s.x")).toBeUndefined();
  });
});
