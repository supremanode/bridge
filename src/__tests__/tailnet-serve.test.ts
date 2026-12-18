/**
 * W19: a machine on a tailnet serves a recipe's whole app itself, with `tailscale serve`.
 * The commands are checked with a stand-in for the real `tailscale` program; nothing is run here.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRecipe } from "../recipes.js";
import { createTailnetServe, serveArgs, serveFailure, servePort, serveUrl, unserveArgs, type ServeRunner } from "../tailnetServe.js";

const NAME = "mac.tail1234.ts.net";
type Call = { file: string; args: string[]; timeout?: number };

/** A stand-in for `tailscale` that notes every call and answers as told. */
function fakeTailscale(fail: RegExp | null = null) {
  const calls: Call[] = [];
  const run: ServeRunner = vi.fn(async (file: string, args: string[], opts: { timeout: number }) => {
    calls.push({ file, args, timeout: opts.timeout });
    if (fail && fail.test(args.join(" "))) throw Object.assign(new Error("exit 1"), { stderr: "tailscale said no" });
    return { stdout: "", stderr: "" };
  });
  return { calls, run };
}

const HOME = mkdtempSync(join(tmpdir(), "sn-serve-"));
const BUNDLED = mkdtempSync(join(tmpdir(), "sn-serve-empty-"));
const writeRecipe = (id: string, extra: Record<string, unknown>) => {
  mkdirSync(join(HOME, ".suprema", "widgets"), { recursive: true });
  writeFileSync(join(HOME, ".suprema", "widgets", `${id}.json`), JSON.stringify({
    schema: 1, id, name: id === "comfy" ? "ComfyUI" : "Old app", port: 8188, homepage: `https://${id}.example`, maintainer: "me@example.com",
    actions: [{ id: "status", label: "Status", fields: [], request: { method: "GET", path: "/" }, result: { type: "status" } }], ...extra,
  }));
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the commands (W19)", () => {
  it("the app's port is published 10 000 higher, as long as that fits", () => {
    expect(servePort(8188)).toBe(18188);
    expect(servePort(11434)).toBe(21434);
    expect(servePort(57000)).toBeNull();
    expect(servePort(0)).toBeNull();
    expect(serveArgs(8188)).toEqual(["serve", "--bg", "--https=18188", "http://127.0.0.1:8188"]);
    expect(unserveArgs(8188)).toEqual(["serve", "--https=18188", "off"]);
    expect(serveArgs(57000)).toBeNull();
    expect(serveUrl(NAME, 8188)).toBe(`https://${NAME}:18188/`);
    expect(serveUrl(NAME, 57000)).toBeNull();
  });

  it("the failure says what to do, the way the approve page does", () => {
    expect(serveFailure({ stderr: "access denied, run sudo tailscale set --operator=$USER" })).toMatch(/operator=\$USER/);
    expect(serveFailure({ stderr: "HTTPS is not enabled for this tailnet" })).toMatch(/HTTPS certificates/);
    expect(serveFailure({ message: "connect: no such file or directory" })).toBe("Tailscale is not running on this machine.");
    expect(serveFailure({ stderr: "something odd\nmore" })).toBe("tailscale serve failed: something odd");
  });
});

describe("serving an app (W19)", () => {
  it("runs tailscale serve once, answers the address, and only extends the time when asked again", async () => {
    const ts = fakeTailscale();
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run, idleMs: 1000 });
    expect(await serve.serve(8188)).toEqual({ ok: true, url: `https://${NAME}:18188/`, command: "tailscale serve --bg --https=18188 http://127.0.0.1:8188" });
    await vi.advanceTimersByTimeAsync(600);
    expect(await serve.serve(8188)).toMatchObject({ ok: true, url: `https://${NAME}:18188/` });
    expect(ts.calls).toHaveLength(1); // no second `serve` for a port that is already published
    expect(ts.calls[0].file).toBe("tailscale");
    expect(ts.calls[0].timeout).toBe(20_000); // the first time can wait for a certificate
    expect(serve.served()).toEqual([8188]);
    await vi.advanceTimersByTimeAsync(999); // the second call moved the idle moment, so nothing is off yet
    expect(ts.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(ts.calls.map((c) => c.args.join(" "))).toEqual(["serve --bg --https=18188 http://127.0.0.1:8188", "serve --https=18188 off"]);
    expect(serve.served()).toEqual([]);
  });

  it("two asks at the same time share one command", async () => {
    const ts = fakeTailscale();
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run });
    const [a, b] = await Promise.all([serve.serve(8188), serve.serve(8188)]);
    expect(a).toEqual(b);
    expect(ts.calls).toHaveLength(1);
  });

  it("says why it cannot: no tailnet name, a port that does not fit, a command that failed", async () => {
    const ts = fakeTailscale();
    const none = createTailnetServe({ dnsName: () => null, run: ts.run });
    expect(await none.serve(8188)).toEqual({ ok: false, error: "This machine has no Tailscale HTTPS name." });
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run });
    expect(await serve.serve(57000)).toEqual({ ok: false, error: "Port 57000 + 10000 does not fit in a TCP port." });
    expect(ts.calls).toHaveLength(0); // nothing was run for either
    const broken = createTailnetServe({ dnsName: () => NAME, run: fakeTailscale(/serve --bg/).run });
    const answer = await broken.serve(8188);
    expect(answer).toEqual({ ok: false, error: "tailscale serve failed: tailscale said no" });
    expect(broken.served()).toEqual([]); // a failed command leaves nothing behind
  });

  it("a port goes off the tailnet when it is released, and all of them when the bridge stops", async () => {
    const ts = fakeTailscale();
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run });
    await serve.serve(8188);
    await serve.serve(11434);
    expect(serve.served()).toEqual([8188, 11434]);
    await serve.release(8188);
    expect(serve.served()).toEqual([11434]);
    await serve.stopAll();
    expect(serve.served()).toEqual([]);
    expect(ts.calls.map((c) => c.args.join(" "))).toEqual([
      "serve --bg --https=18188 http://127.0.0.1:8188",
      "serve --bg --https=21434 http://127.0.0.1:11434",
      "serve --https=18188 off",
      "serve --https=21434 off",
    ]);
    await serve.release(8188); // not served: nothing is asked of tailscale
    expect(ts.calls).toHaveLength(4);
  });
});

describe("__serve__ through runRecipe (W19)", () => {
  it("serves the recipe's app, whatever port the caller put in the values", async () => {
    writeRecipe("comfy", { fullApp: { path: "/" } });
    const ts = fakeTailscale();
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run });
    const out = await runRecipe("comfy", "__serve__", { port: 9999 }, { home: HOME, bundledDir: BUNDLED, serve });
    expect(out).toMatchObject({ ok: true, result: { ok: true, url: `https://${NAME}:18188/`, command: "tailscale serve --bg --https=18188 http://127.0.0.1:8188" } });
    expect(ts.calls[0].args).toContain("http://127.0.0.1:8188");
  });

  it("refuses a recipe without a whole app, and a bridge that cannot serve", async () => {
    writeRecipe("old", {});
    const ts = fakeTailscale();
    const serve = createTailnetServe({ dnsName: () => NAME, run: ts.run });
    const no = await runRecipe("old", "__serve__", undefined, { home: HOME, bundledDir: BUNDLED, serve });
    expect(no).toMatchObject({ ok: false, error: "Old app cannot be opened as a full app" });
    const cannot = await runRecipe("comfy", "__serve__", undefined, { home: HOME, bundledDir: BUNDLED });
    expect(cannot).toMatchObject({ ok: false, error: "this machine cannot serve apps over a tailnet" });
    expect(ts.calls).toHaveLength(0);
  });
});
