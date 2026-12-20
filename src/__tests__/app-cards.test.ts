/** My Apps P01: port cards are local recipes, added and removed only through two safe functions. */
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAppCard, removeAppCard } from "../appCards.js";
import { findRecipe, loadRecipes } from "../recipes.js";
import { ownBridgePorts } from "../tunnel.js";

const homes: string[] = [];
function home(): string { const h = mkdtempSync(join(tmpdir(), "app-cards-")); homes.push(h); return h; }
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
const own = ownBridgePorts(9765);

describe("port cards (My Apps P01)", () => {
  it("adds a card, and the tunnel's recipe lookup opens it as a whole app", () => {
    const h = home();
    const r = addAppCard({ port: 8188, name: "  ComfyUI  " }, { home: h, ownPorts: own });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.recipeId).toMatch(/^app-[0-9a-f]{8}$/);
    const found = findRecipe(loadRecipes({ home: h }), r.recipeId);
    expect(found?.recipe).toMatchObject({ name: "ComfyUI", port: 8188, fullApp: { path: "/" }, actions: [] });
    expect(found?.trust).toBe("yours");
  });

  it("writes the file private to the user (0600) in a private folder (0700)", () => {
    const h = home();
    const r = addAppCard({ port: 3000, name: "Dev" }, { home: h, ownPorts: own });
    if (!r.ok) throw new Error("add failed");
    const dir = join(h, ".suprema", "widgets");
    expect(statSync(join(dir, `${r.recipeId}.json`)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a database port, a low port, a port over 65535, this bridge's own port and a non-number", () => {
    const h = home();
    const refuse = (port: unknown) => addAppCard({ port, name: "x" }, { home: h, ownPorts: own });
    expect(refuse(5432)).toEqual({ ok: false, error: "blocked_port" });
    expect(refuse(9765)).toEqual({ ok: false, error: "blocked_port" });
    expect(refuse(80)).toEqual({ ok: false, error: "bad_port" });
    expect(refuse(70000)).toEqual({ ok: false, error: "bad_port" });
    expect(refuse("8188")).toEqual({ ok: false, error: "bad_port" });
    expect(refuse(8188.5)).toEqual({ ok: false, error: "bad_port" });
    expect(existsSync(join(h, ".suprema", "widgets"))).toBe(false); // nothing was written
  });

  it("refuses a name that is empty, too long, or has a control character; 40 characters is fine", () => {
    const h = home();
    const name = (n: unknown) => addAppCard({ port: 8188, name: n }, { home: h, ownPorts: own });
    expect(name("")).toEqual({ ok: false, error: "bad_name" });
    expect(name("   ")).toEqual({ ok: false, error: "bad_name" });
    expect(name("a".repeat(41))).toEqual({ ok: false, error: "bad_name" });
    expect(name("bad\nname")).toEqual({ ok: false, error: "bad_name" });
    expect(name(7)).toEqual({ ok: false, error: "bad_name" });
    expect(name("a".repeat(40)).ok).toBe(true);
  });

  it("stops at 200 cards", () => {
    const h = home();
    const dir = join(h, ".suprema", "widgets");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 200; i++) writeFileSync(join(dir, `app-${i.toString(16).padStart(8, "0")}.json`), "{}");
    expect(addAppCard({ port: 8188, name: "x" }, { home: h, ownPorts: own })).toEqual({ ok: false, error: "too_many" });
  });

  it("removes only app-<hex> cards: a path, another recipe or a missing id removes nothing", () => {
    const h = home();
    const dir = join(h, ".suprema", "widgets");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "comfyui.json"), "{}");
    writeFileSync(join(h, "x.json"), "{}");
    for (const id of ["../x", "comfyui", "app-zzzzzzzz", "app-12345678", "", 7, null, "app-12345678/../../x"]) {
      expect(removeAppCard(id, { home: h })).toBe(false);
    }
    expect(readdirSync(dir)).toEqual(["comfyui.json"]);
    expect(existsSync(join(h, "x.json"))).toBe(true);
    const r = addAppCard({ port: 8188, name: "ok" }, { home: h, ownPorts: own });
    if (!r.ok) throw new Error("add failed");
    expect(removeAppCard(r.recipeId, { home: h })).toBe(true);
    expect(readdirSync(dir)).toEqual(["comfyui.json"]);
  });
});
