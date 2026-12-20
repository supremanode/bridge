/** Block S01: the models each agent offers: pi scoped or full, Claude's fixed list plus the user's setting, Codex's catalogue, an ACP agent's own. */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpAdvertises, allAgentModels, modelsFor, modelsForHeader, noteAcpModels, parsePiList, resetAcpModels, scopeModels } from "../agentModels.js";

const PI_OUT = `[pi-intercom-adapter] Bridge already running (PID lock), skipping.
[suprema-bridge-endpoint] FACTORY ENTRY
provider           model                                               context  max-out  thinking  images
claude-pro-bridge  claude-haiku-bridge                                 1M       128K     yes       yes
openrouter         ~anthropic/claude-sonnet-latest                     1M       128K     yes       yes
zai                glm-5.3                                             200K     8192     yes       no
zai                glm-5.3-flash                                       200K     8192     no        no
zai                glm-5.4                                             200K     16K      yes       no
`;

const homes: string[] = [];
function home(files: Record<string, string> = {}): string {
  const h = mkdtempSync(join(tmpdir(), "models-"));
  homes.push(h);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(h, rel, ".."), { recursive: true }); writeFileSync(join(h, rel), text); }
  return h;
}
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
beforeEach(() => resetAcpModels());

describe("pi", () => {
  it("reads the table, skips log lines and the header", () => {
    const list = parsePiList(PI_OUT);
    expect(list.map((m) => m.id)).toEqual(["claude-pro-bridge/claude-haiku-bridge", "openrouter/~anthropic/claude-sonnet-latest", "zai/glm-5.3", "zai/glm-5.3-flash", "zai/glm-5.4"]);
    expect(list[2]).toEqual({ id: "zai/glm-5.3", label: "glm-5.3 (zai)" });
  });

  it("shows the scoped models when the user set some, in the order they gave", async () => {
    const h = home({ ".pi/agent/settings.json": JSON.stringify({ enabledModels: ["zai/glm-5.4", "zai/glm-5.3-flash", "nobody/none"] }) });
    const r = await modelsFor("pi", { home: h, run: async () => PI_OUT });
    expect(r.scoped).toBe(true);
    expect(r.models.map((m) => m.id)).toEqual(["zai/glm-5.4", "zai/glm-5.3-flash"]);
  });

  it("with no scoped list it shows everything pi lists; a pattern may use * and a :thinking suffix", async () => {
    const h = home();
    const all = await modelsFor("pi", { home: h, run: async () => PI_OUT });
    expect(all).toMatchObject({ scoped: false });
    expect(all.models).toHaveLength(5);
    expect(scopeModels(parsePiList(PI_OUT), ["zai/glm-5.3*", "glm-5.4:high"]).map((m) => m.id)).toEqual(["zai/glm-5.3", "zai/glm-5.3-flash", "zai/glm-5.4"]);
  });

  it("an enabledModels list that matches nothing falls back to the full list; a pi that fails gives an empty list", async () => {
    const h = home({ ".pi/agent/settings.json": JSON.stringify({ enabledModels: ["gone/model"] }) });
    expect((await modelsFor("pi", { home: h, run: async () => PI_OUT })).scoped).toBe(false);
    const failed = await modelsFor("pi", { home: h, run: async () => { throw new Error("timed out"); } });
    expect(failed.models).toEqual([]);
  });

  it("a settings file that is not JSON is ignored", async () => {
    const h = home({ ".pi/agent/settings.json": "{ nope" });
    expect((await modelsFor("pi", { home: h, run: async () => PI_OUT })).models).toHaveLength(5);
  });
});

describe("Claude Code, Codex and ACP agents", () => {
  it("Claude Code: the aliases, with the user's own setting first when it is not one of them", async () => {
    expect((await modelsFor("claude-code", { home: home() })).models.map((m) => m.id)).toEqual(["sonnet", "opus", "haiku"]);
    const r = await modelsFor("claude-code", { home: home({ ".claude/settings.json": JSON.stringify({ model: "claude-opus-4-5" }) }) });
    expect(r.models[0]).toEqual({ id: "claude-opus-4-5", label: "claude-opus-4-5 (your setting)" });
    expect(r.models).toHaveLength(4);
    const same = await modelsFor("claude-code", { home: home({ ".claude/settings.json": JSON.stringify({ model: "opus" }) }) });
    expect(same.models).toHaveLength(3);
  });

  it("Codex: the catalogue it fetched, without hidden models, and the model in config.toml", async () => {
    const h = home({
      ".codex/models_cache.json": JSON.stringify({ models: [{ slug: "gpt-a", display_name: "GPT A" }, { slug: "gpt-b", visibility: "hide" }, { slug: "bad slug" }] }),
      ".codex/config.toml": 'model = "gpt-mine"\nother = 1\n',
    });
    const r = await modelsFor("codex", { home: h });
    expect(r.models).toEqual([{ id: "gpt-mine", label: "gpt-mine (your setting)" }, { id: "gpt-a", label: "GPT A" }]);
    expect((await modelsFor("codex", { home: home() })).models).toEqual([]); // nothing known: empty, not a guess
  });

  it("an ACP agent lists only what it told us, and set_model is safe only for those", async () => {
    expect((await modelsFor("acp:qwen")).models).toEqual([]);
    noteAcpModels("acp:qwen", [{ modelId: "qwen-max", name: "Qwen Max" }, { modelId: "qwen-max" }, { id: "qwen-plus" }, { nope: 1 }]);
    expect((await modelsFor("acp:qwen")).models).toEqual([{ id: "qwen-max", label: "Qwen Max" }, { id: "qwen-plus", label: "qwen-plus" }]);
    expect(acpAdvertises("acp:qwen", "qwen-plus")).toBe(true);
    expect(acpAdvertises("acp:qwen", "other")).toBe(false);
    expect(acpAdvertises("acp:goose", "qwen-plus")).toBe(false);
    noteAcpModels("acp:qwen", "not a list"); // a bad answer changes nothing
    expect(acpAdvertises("acp:qwen", "qwen-plus")).toBe(true);
  });

  it("an agent nobody knows has an empty list and never throws", async () => {
    expect((await modelsFor("aider")).models).toEqual([]);
  });
});

describe("what goes to the relay", () => {
  it("keeps ids and labels only, a dozen per agent with the count of the rest, and leaves agents with no models out", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `p/m${i}`, label: `m${i}` }));
    const header = modelsForHeader({ pi: { models: many, scoped: true, source: "x" }, codex: { models: [], scoped: false, source: "x" } });
    expect(Object.keys(header)).toEqual(["pi"]);
    expect(header.pi.models).toHaveLength(12);
    expect(header.pi).toMatchObject({ scoped: true, more: 18 });
    const lists = await allAgentModels(["claude-code", "claude-code", "pi"], { home: home(), run: async () => PI_OUT });
    expect(Object.keys(lists).sort()).toEqual(["claude-code", "pi"]);
  });
});
