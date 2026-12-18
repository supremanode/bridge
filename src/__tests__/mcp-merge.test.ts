// v4 T36: tool servers (MCP) merged into what each coding agent reads.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { localMcpOf, RESERVED_NAMES, acpMcpServers, claudeMcpConfig, codexMcp, MCP_SERVERS_MAX, mcpServersOf, serverName } from "../mcpMerge.js";

const gate = { command: "/usr/bin/node", args: ["/p/permission-mcp.mjs", "--relay", "https://relay.test", "--task", "task-1"], env: { SUPREMA_AUTH_HEADERS: "{}" } };

describe("what the relay sent (v4 T36)", () => {
  it("keeps well-formed servers and drops the rest", () => {
    const out = mcpServersOf([
      { name: "GitHub", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t1" } },
      { name: "no-url" },
      { name: "bad-url", url: "file:///etc/passwd" },
      { name: "space", url: "https://relay.test/a b" },
      { name: "bad-header", url: "https://relay.test/mcp/c2", headers: { "X Key": "v", Authorization: "a\r\nb" } },
      "junk",
      null,
    ]);
    expect(out).toEqual([
      { name: "github", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t1" } },
      { name: "bad-header", url: "https://relay.test/mcp/c2", headers: {} },
    ]);
    expect(mcpServersOf(undefined)).toEqual([]);
    expect(mcpServersOf({ name: "x", url: "https://x.test" })).toEqual([]);
  });

  it("gives every server a name the agents accept, never the gate's", () => {
    expect(serverName("My Tools!!", new Set())).toBe("my-tools");
    expect(serverName("suprema", new Set())).toBe("suprema-1");
    expect(serverName("--", new Set())).toBeNull();
    expect(serverName(42, new Set())).toBe("42");
    const out = mcpServersOf([
      { name: "Docs", url: "https://relay.test/1" },
      { name: "docs", url: "https://relay.test/2" },
      { name: "DOCS", url: "https://relay.test/3" },
    ]);
    expect(out.map((s) => s.name)).toEqual(["docs", "docs-2", "docs-3"]);
  });

  it("at most eight servers and eight headers each", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `s${i}`, url: `https://relay.test/mcp/${i}` }));
    expect(mcpServersOf(many)).toHaveLength(MCP_SERVERS_MAX);
    const headers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`X-H${i}`, "v"]));
    expect(Object.keys(mcpServersOf([{ name: "s", url: "https://relay.test", headers }])[0].headers ?? {})).toHaveLength(8);
  });
});

describe("Claude Code (v4 T36)", () => {
  it("one config: the permission gate and one HTTP entry per tool server", () => {
    const cfg = claudeMcpConfig(gate, [{ name: "github", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t1" } }, { name: "docs", url: "https://relay.test/mcp/c2" }]);
    const servers = (cfg as { mcpServers: Record<string, unknown> }).mcpServers;
    expect(Object.keys(servers)).toEqual(["suprema", "github", "docs"]);
    expect(servers.suprema).toBe(gate);
    expect(servers.github).toEqual({ type: "http", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t1" } });
    expect(servers.docs).toEqual({ type: "http", url: "https://relay.test/mcp/c2" });
  });

  it("without a gate only the tool servers are in it", () => {
    expect(claudeMcpConfig(null, [{ name: "a", url: "https://relay.test/a" }])).toEqual({ mcpServers: { a: { type: "http", url: "https://relay.test/a" } } });
    expect(claudeMcpConfig(gate, [])).toEqual({ mcpServers: { suprema: gate } });
  });
});

describe("Codex (v4 T36)", () => {
  it("command-line overrides; the token arrives by environment variable", () => {
    const { args, env } = codexMcp([
      { name: "github", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer task-token-1", "X-Trace": "on" } },
      { name: "plain", url: "https://relay.test/mcp/c2" },
    ]);
    expect(args).toEqual([
      "-c", 'mcp_servers.github.url="https://relay.test/mcp/c1"',
      "-c", 'mcp_servers.github.bearer_token_env_var="SUPREMA_MCP_GITHUB"',
      "-c", 'mcp_servers.github.http_headers={ "X-Trace" = "on" }',
      "-c", 'mcp_servers.plain.url="https://relay.test/mcp/c2"',
    ]);
    expect(env).toEqual({ SUPREMA_MCP_GITHUB: "task-token-1" });
    expect(args.join(" ")).not.toContain("task-token-1");
  });

  it("a header that is not a bearer stays a header; quotes and backslashes are escaped", () => {
    const { args, env } = codexMcp([{ name: "s", url: 'https://relay.test/a"b\\c', headers: { authorization: "Basic abc", "X-Q": 'say "hi"' } }]);
    expect(args).toEqual(['-c', 'mcp_servers.s.url="https://relay.test/a\\"b\\\\c"', "-c", 'mcp_servers.s.http_headers={ "authorization" = "Basic abc", "X-Q" = "say \\"hi\\"" }']);
    expect(env).toEqual({});
    expect(codexMcp([])).toEqual({ args: [], env: {} });
  });
});

describe("the Agent Client Protocol (v4 T36)", () => {
  it("session/new gets one entry per tool server", () => {
    expect(acpMcpServers([{ name: "github", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t" } }, { name: "b", url: "https://relay.test/b" }])).toEqual([
      { name: "github", url: "https://relay.test/mcp/c1", headers: { Authorization: "Bearer t" } },
      { name: "b", url: "https://relay.test/b" },
    ]);
    expect(acpMcpServers([])).toEqual([]);
  });

});

describe("the bridge wires it (v4 T36)", () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

  it("Claude: the servers go into the per-task config, which is read in every mode and removed after the run", () => {
    const s = read("interactiveSession.ts");
    // v4 X03: the last argument carries the guarded-actions list for the Allow-everything seatbelt.
    expect(s).toContain("mcpCfgPath = writeMcpConfig(opts.taskId, opts.relayUrl, opts.authHeaders, servers, gate, local, seatbelt ? { guarded: parseGuarded(opts.guarded) } : null);");
    expect(s).toContain("if ((gate || servers.length > 0 || local.length > 0) && opts.taskId && opts.relayUrl && opts.authHeaders) {");
    expect(s).toContain('!permArgs.includes("--mcp-config") ? ["--mcp-config", mcpCfgPath] : [];');
    expect(s).toContain("await runOnce([...permArgs, ...mcpArgs]);");
    expect(s).toContain("finally { if (mcpCfgPath) { try { rmSync(mcpCfgPath); } catch {} }");
  });

  it("Codex: the overrides and the environment; ACP: the new session; every path gets the task's servers", () => {
    const s = read("interactiveSession.ts");
    expect(s).toContain("...codexApprovalArgs(effectiveApprovals(opts.approvals)), ...mcp.args, ...resumeArgs, ...modelArgs, opts.message");
    expect(s).toContain('env: { ...process.env, TERM: "dumb", ...mcp.env },');
    expect(read("acpHarness.ts")).toContain('client.request("session/new", { cwd: o.cwd, mcpServers: acpMcpServers(o.mcpServers ?? [], o.mcpLocal ?? []) }, 180_000)');
    expect(read("index.ts").match(/mcpServers: task\.mcpServers/g)).toHaveLength(3);
  });
});

describe("servers of the machine itself (v4 T38)", () => {
  const gate = { command: "node", args: ["gate.mjs"], env: { SUPREMA_AUTH_HEADERS: "{}" } };
  const sent = [
    { name: "files", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { ROOT: "/tmp" } },
    { name: "Nope!", command: "", args: [] }, // no command
    { name: "files", command: "dup", args: [] }, // the same name again
    { name: "bad", command: "x", args: ["a\nb"] }, // a line break inside an argument
    { name: "badenv", command: "x", args: [], env: { "1BAD": "v" } }, // not a variable name
    { name: "own", command: "x", args: [], env: { "with space": "v" } },
  ];

  it("keeps the sound ones and gives each its own name", () => {
    expect(localMcpOf(sent).map((s) => [s.name, s.command, s.args, s.env])).toEqual([
      ["files", "npx", ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], { ROOT: "/tmp" }],
      ["files-2", "dup", [], undefined],
    ]);
    expect(localMcpOf("nope")).toEqual([]);
    expect(localMcpOf(Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, command: "x", args: [] }))).length).toBe(8);
  });

  it("does not take the name of a tool server", () => {
    const remote = mcpServersOf([{ name: "files", url: "https://relay.test/mcp/t" }]);
    const own = localMcpOf([{ name: "files", command: "ls", args: [] }], new Set([...RESERVED_NAMES, ...remote.map((s) => s.name)]));
    expect(own.map((s) => s.name)).toEqual(["files-2"]);
  });

  it("Claude Code's file holds the gate, the tool servers and the machine's own", () => {
    const cfg = claudeMcpConfig(gate, mcpServersOf([{ name: "notion", url: "https://relay.test/mcp/n" }]), localMcpOf(sent));
    expect(cfg).toEqual({
      mcpServers: {
        suprema: gate,
        notion: { type: "http", url: "https://relay.test/mcp/n" },
        files: { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { ROOT: "/tmp" } },
        "files-2": { type: "stdio", command: "dup", args: [] },
      },
    });
  });

  it("Codex gets the command, the names of the variables, and the values by environment — never the agent's own", () => {
    const m = codexMcp([], localMcpOf([{ name: "gh", command: "npx", args: ["-y", "x"], env: { GITHUB_TOKEN: "ghp_1", OPENAI_API_KEY: "sk-other" } }]));
    expect(m.args).toEqual(["-c", 'mcp_servers.gh.command="npx"', "-c", 'mcp_servers.gh.args=["-y", "x"]', "-c", 'mcp_servers.gh.env_vars=["GITHUB_TOKEN", "OPENAI_API_KEY"]']);
    expect(m.env).toEqual({ GITHUB_TOKEN: "ghp_1" });
    expect(codexMcp([], localMcpOf([{ name: "ls", command: "ls", args: [] }])).args).toEqual(["-c", 'mcp_servers.ls.command="ls"']);
  });

  it("the Agent Client Protocol gets both kinds", () => {
    expect(acpMcpServers(mcpServersOf([{ name: "notion", url: "https://relay.test/mcp/n" }]), localMcpOf(sent))).toEqual([
      { name: "notion", url: "https://relay.test/mcp/n" },
      { name: "files", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { ROOT: "/tmp" } },
      { name: "files-2", command: "dup", args: [] },
    ]);
  });
});
