#!/usr/bin/env node
/**
 * Copies the example recipes (recipes/ next to package.json) next to the
 * compiled files, so that dist/recipes/*.json exists wherever dist/index.js
 * runs from. The bridge reads them at run time (recipes.ts, W09) to notice
 * when Ollama, ComfyUI or n8n is already running and offer "Add".
 *
 * Runs on `pnpm build` (the "build" script in apps/bridge/package.json).
 * Fails the build when the folder holds no recipe: the bridge would then
 * silently stop detecting anything.
 */
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "recipes");
const to = join(root, "dist", "recipes");

const files = readdirSync(from).filter((f) => f.endsWith(".json")).sort();
if (!files.length) {
  console.error("recipes: no example recipe in recipes/ — the build stops here");
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const f of files) cpSync(join(from, f), join(to, f));
console.log(`recipes: ${files.length} example recipe(s) copied to dist/recipes (${files.join(", ")})`);
