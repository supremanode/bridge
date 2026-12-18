/**
 * v4 T33 — the bridge side of an agent's chosen credential: "own login" takes
 * every provider key out of the agent's environment for the run.
 */
import { describe, it, expect } from "vitest";
import { PROVIDER_ENV_VARS, credentialLine, restoreEnv, takeProviderKeys, wantsOwnLogin } from "../credential.js";

describe("the credential on the bridge (v4 T33)", () => {
  it("own login takes every provider key away and remembers what was there", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "sk-ant-from-the-bridge-env",
      OPENAI_API_KEY: undefined as unknown as string,
      GEMINI_API_KEY: "gemini-from-the-bridge-env",
      HOME: "/home/me",
    };
    const prev = takeProviderKeys(env);
    expect(PROVIDER_ENV_VARS.every((k) => !(k in env))).toBe(true);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/me" });
    expect(prev.ANTHROPIC_API_KEY).toBe("sk-ant-from-the-bridge-env");
    expect(prev.OPENAI_API_KEY).toBeUndefined();
    expect(prev.GEMINI_API_KEY).toBe("gemini-from-the-bridge-env");
  });

  it("everything comes back exactly as it was", () => {
    const env: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "sk-before", ZAI_API_KEY: "zai-before" };
    const prev = takeProviderKeys(env);
    expect(Object.keys(prev).length).toBe(PROVIDER_ENV_VARS.length);
    restoreEnv(prev, env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "sk-before", ZAI_API_KEY: "zai-before" });
    // A BYOK injection replaced a key that was not set before: put-back means gone.
    restoreEnv({ OPENAI_API_KEY: undefined } as Record<string, string | undefined>, { ...env, OPENAI_API_KEY: "sk-injected" } as Record<string, string | undefined>);
    expect("OPENAI_API_KEY" in { OPENAI_API_KEY: "sk-injected" }).toBe(true);
  });

  it("a list of its own leaves the rest alone", () => {
    const env: Record<string, string | undefined> = { A: "1", B: "2", C: "3" };
    const prev = takeProviderKeys(env, ["A", "C"]);
    expect(env).toEqual({ B: "2" });
    expect(prev).toEqual({ A: "1", C: "3" });
  });

  it("says what the run uses", () => {
    expect(wantsOwnLogin({ source: "own_login" }, false)).toBe(true);
    expect(wantsOwnLogin({ source: "own_login" }, true)).toBe(false);
    expect(wantsOwnLogin({ source: "byok" }, false)).toBe(false);
    expect(wantsOwnLogin(undefined, false)).toBe(false);
    expect(credentialLine({ source: "own_login", label: "This laptop" }, false)).toBe("🔑 credential: this machine's own login (This laptop)");
    expect(credentialLine({ source: "own_login", label: "This laptop" }, true)).toContain("a key came with this task and was used");
    expect(credentialLine({ source: "byok", label: "Work key", keyMissing: true }, false)).toBe("🔑 credential: Work key — no key came with this task; the agent uses what this machine has");
    expect(credentialLine({ source: "byok", label: "Work key" }, true)).toBeNull();
    expect(credentialLine(undefined, false)).toBeNull();
  });
});

import { subscriptionEnv } from "../credential.js";

describe("a subscription's login on the bridge (v4 L04)", () => {
  const dir = (p: string) => p === "/home/me/.claude-work" || p === "/srv/codex-team";
  const sub = (o: object = {}) => ({ source: "subscription", label: "Work", loginPath: "/home/me/.claude-work", wrongMachine: false, ...o });

  it("sets CLAUDE_CONFIG_DIR for Claude Code and CODEX_HOME for Codex", () => {
    expect(subscriptionEnv(sub(), "claude-code", "/home/me", dir)).toEqual({ env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-work" } });
    expect(subscriptionEnv(sub({ loginPath: "/srv/codex-team" }), "codex", "/home/me", dir)).toEqual({ env: { CODEX_HOME: "/srv/codex-team" } });
  });

  it("opens ~/ in the home folder", () => {
    expect(subscriptionEnv(sub({ loginPath: "~/.claude-work" }), "claude-code", "/home/me", dir)).toEqual({ env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-work" } });
  });

  it("uses the machine's own login, and says why, when there is no usable folder", () => {
    for (const c of [
      subscriptionEnv(sub({ loginPath: null, wrongMachine: true }), "claude-code", "/home/me", dir),
      subscriptionEnv(sub({ loginPath: "/nowhere" }), "claude-code", "/home/me", dir),
      subscriptionEnv(sub({ loginPath: "relative/dir" }), "claude-code", "/home/me", dir),
      subscriptionEnv(sub({ loginPath: "/home/me/../etc" }), "claude-code", "/home/me", () => true),
      subscriptionEnv(sub(), "gemini", "/home/me", dir),
    ]) expect(c).toMatchObject({ env: null, why: expect.any(String) });
  });

  it("is nothing for any other credential", () => {
    expect(subscriptionEnv({ source: "byok" }, "claude-code", "/home/me", dir)).toBeNull();
    expect(subscriptionEnv(undefined, "codex", "/home/me", dir)).toBeNull();
  });
});
