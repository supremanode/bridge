/**
 * Widgets v2, W02: the bridge's recipe loader.
 *
 * Each case works in a temporary HOME so the real ~/.suprema is never read.
 * The last case keeps the bridge's copy of the validator identical to the one
 * in packages/shared-types (the bridge is also published on its own, where that
 * package does not exist).
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalJson, loadRecipes, recipeDirs, recipeHash, recipeSummary, resetRecipeCache, type CatalogFile } from "../recipes.js";
import type { WidgetRecipe } from "../widgetRecipe.js";

const OLLAMA: WidgetRecipe = {
  schema: 1,
  id: "ollama",
  name: "Ollama",
  homepage: "https://ollama.com",
  maintainer: "Suprema Node",
  port: 11434,
  detect: { path: "/api/tags" },
  actions: [],
};

let home: string;
let dirs: { local: string; catalog: string };

function writeLocal(name: string, data: unknown, at?: Date): string {
  mkdirSync(dirs.local, { recursive: true });
  const file = join(dirs.local, name);
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  if (at) utimesSync(file, at, at);
  return file;
}

function writeCatalog(data: CatalogFile, at?: Date): void {
  mkdirSync(join(dirs.catalog, ".."), { recursive: true });
  const file = dirs.catalog;
  writeFileSync(file, JSON.stringify(data));
  if (at) utimesSync(file, at, at);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "suprema-recipes-"));
  dirs = recipeDirs(home);
  resetRecipeCache();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("loadRecipes", () => {
  it("lists nothing for a home without recipe files", () => {
    expect(loadRecipes({ home })).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("loads a valid local file as the user's own recipe with its hash", () => {
    writeLocal("ollama.json", OLLAMA);
    const list = loadRecipes({ home });
    expect(list).toHaveLength(1);
    expect(list[0].trust).toBe("yours");
    expect(list[0].source).toBe("local");
    expect(list[0].file).toBe(join(dirs.local, "ollama.json"));
    expect(list[0].hash).toMatch(/^[a-f0-9]{64}$/);
    // validateRecipe fills the default base path, so the hash covers the recipe as listed.
    expect(list[0].hash).toBe(createHash("sha256").update(canonicalJson({ ...OLLAMA, basePath: "/" })).digest("hex"));
    expect(recipeHash(list[0].recipe)).toBe(list[0].hash);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("fills the default base path and gives a summary without request details", () => {
    writeLocal("ollama.json", OLLAMA);
    const [r] = loadRecipes({ home });
    expect(r.recipe.basePath).toBe("/");
    expect(recipeSummary(r, false)).toEqual({
      id: "ollama", name: "Ollama", trust: "yours", hash: r.hash, port: 11434, reachable: false, hasFullApp: false, actions: [],
    });
  });

  it("skips an invalid file with one line and lists the others", () => {
    writeLocal("bad.json", { ...OLLAMA, port: 0, id: "Bad Id", actions: "none" });
    writeLocal("good.json", { ...OLLAMA, id: "good-one" });
    const list = loadRecipes({ home });
    expect(list.map((r) => r.recipe.id)).toEqual(["good-one"]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    const line = String(vi.mocked(console.warn).mock.calls[0][0]);
    expect(line).toMatch(/^\[recipes\] skipped .*bad\.json: /);
    expect(line).toMatch(/\(\+2 more\)$/);
  });

  it("skips a file that is not JSON, and one that is too large", () => {
    writeLocal("broken.json", "{ not json");
    writeLocal("huge.json", JSON.stringify({ ...OLLAMA, name: "x".repeat(70 * 1024) }));
    const list = loadRecipes({ home });
    expect(list).toEqual([]);
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(console.warn).mock.calls[0][0])).toMatch(/not JSON/);
    expect(String(vi.mocked(console.warn).mock.calls[1][0])).toMatch(/under 65536 bytes/);
  });

  it("reads a file that holds several recipes", () => {
    writeLocal("many.json", [{ ...OLLAMA, id: "one" }, { ...OLLAMA, id: "two" }, { ...OLLAMA, id: "three", port: 70000 }]);
    expect(loadRecipes({ home }).map((r) => r.recipe.id)).toEqual(["one", "two"]);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("reads the catalog and lists verified entries only: a community entry is skipped (My Apps P10)", () => {
    writeCatalog({
      v: 1,
      issuedAt: "2026-12-11T00:00:00Z",
      recipes: [
        { recipe: { ...OLLAMA, id: "comfyui", port: 8188 }, trust: "verified", sha256: "x" },
        { recipe: { ...OLLAMA, id: "n8n", port: 5678 }, trust: "community" },
        { recipe: { ...OLLAMA, id: "strange" }, trust: "yours" },
        { recipe: { ...OLLAMA, id: "broken", port: -1 }, trust: "community" },
      ],
    });
    const list = loadRecipes({ home });
    expect(list.map((r) => [r.recipe.id, r.trust, r.source])).toEqual([["comfyui", "verified", "catalog"]]);
    expect(console.warn).toHaveBeenCalledTimes(3); // n8n and strange: not verified; broken: not verified either
  });

  it("ignores a catalog file that is empty or has another shape", () => {
    writeCatalog({ v: 1 });
    expect(loadRecipes({ home })).toEqual([]);
    writeFileSync(dirs.catalog, "[]");
    expect(loadRecipes({ home })).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("lets the catalog win an id and renames the local one", () => {
    writeLocal("ollama.json", { ...OLLAMA, name: "My Ollama", port: 11434 });
    writeCatalog({ recipes: [{ recipe: OLLAMA, trust: "verified" }] });
    const list = loadRecipes({ home });
    expect(list.map((r) => r.recipe.id)).toEqual(["ollama", "ollama-yours"]);
    expect(list[0].trust).toBe("verified");
    expect(list[1].trust).toBe("yours");
    expect(list[1].recipe.name).toBe("My Ollama");
    // The hash is of the file's content, before the rename.
    expect(list[1].hash).toBe(createHash("sha256").update(canonicalJson({ ...OLLAMA, name: "My Ollama", port: 11434, basePath: "/" })).digest("hex"));
  });

  it("reads a file again only when it changed", () => {
    const t0 = new Date("2026-12-11T10:00:00Z");
    writeLocal("ollama.json", { ...OLLAMA, name: "First" }, t0);
    const first = loadRecipes({ home });
    expect(first[0].recipe.name).toBe("First");
    // Same size and time: the parsed entry is reused.
    const again = loadRecipes({ home });
    expect(again[0]).toBe(first[0]);
    // A new modification time and content: read again.
    writeLocal("ollama.json", { ...OLLAMA, name: "Third" }, new Date(t0.getTime() + 60_000));
    expect(loadRecipes({ home })[0].recipe.name).toBe("Third");
    // Removed: gone.
    rmSync(join(dirs.local, "ollama.json"));
    expect(loadRecipes({ home })).toEqual([]);
  });

  it("sorts local files by name", () => {
    writeLocal("zeta.json", { ...OLLAMA, id: "zeta" });
    writeLocal("alpha.json", { ...OLLAMA, id: "alpha" });
    expect(loadRecipes({ home }).map((r) => r.recipe.id)).toEqual(["alpha", "zeta"]);
  });
});

describe("the validator copy", () => {
  it("apps/bridge/src/widgetRecipe.ts is identical to packages/shared-types/src/widgetRecipe.ts", () => {
    const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
    const shared = here("../../../../packages/shared-types/src/widgetRecipe.ts");
    if (!existsSync(shared)) return; // the bridge published on its own has no monorepo next to it
    const a = readFileSync(here("../widgetRecipe.ts"), "utf8");
    const b = readFileSync(shared, "utf8");
    expect(a).toBe(b);
  });
});
