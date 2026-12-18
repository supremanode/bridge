/**
 * v4 T36: the tool servers (MCP) a task carries, merged into what each coding
 * agent reads.
 *
 * The relay puts them on the task at claim time — each with a task token that
 * ends with the task (T35) — so the user's own tokens for those services stay
 * on the relay. This file only shapes what Claude Code, Codex and the Agent
 * Client Protocol take; it starts nothing and talks to nobody.
 */

export interface McpServerRef {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

export const MCP_SERVERS_MAX = 8;
export const MCP_HEADERS_MAX = 8;
export const RESERVED_NAMES = ["suprema"];

/** A server name the three agents accept: small letters, digits, dashes; never the gate's own name. */
export function serverName(raw: unknown, taken: Set<string>): string | null {
  const base = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!/^[a-z0-9]/.test(base)) return null;
  let name = RESERVED_NAMES.includes(base) ? `${base}-1` : base;
  let n = 2;
  while (taken.has(name)) {
    const tail = `-${n++}`;
    name = base.slice(0, 32 - tail.length) + tail;
  }
  return name;
}

/** What the relay sent, checked: an array of well-formed servers, at most eight, distinct names. */
export function mcpServersOf(value: unknown): McpServerRef[] {
  const out: McpServerRef[] = [];
  const taken = new Set<string>(RESERVED_NAMES);
  if (!Array.isArray(value)) return out;
  for (const v of value) {
    if (out.length >= MCP_SERVERS_MAX) break;
    if (!v || typeof v !== "object") continue;
    const url = typeof v.url === "string" ? v.url.trim() : "";
    if (url.length > 2048 || /\s/.test(url) || !/^https?:\/\/\S{1,2000}$/i.test(url)) continue;
    const name = serverName(v.name, taken);
    if (!name) continue;
    const headers: Record<string, string> = {};
    if (v.headers && typeof v.headers === "object") {
      for (const [k, val] of Object.entries(v.headers as Record<string, unknown>)) {
        if (Object.keys(headers).length >= MCP_HEADERS_MAX) break;
        if (/^[A-Za-z0-9-]{1,64}$/.test(k) && typeof val === "string" && val.length <= 4096 && !/[\r\n]/.test(val)) headers[k] = val;
      }
    }
    taken.add(name);
    out.push({ name, url, headers });
  }
  return out;
}

/** v4 T38: a server that runs on the machine itself (stdio), with the values it reads. */
export interface LocalMcpRef {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}
export const LOCAL_SERVERS_MAX = 8;
export const LOCAL_ARGS_MAX = 32;
export const LOCAL_ENV_MAX = 16;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NO_BREAK = (s: string) => !/[\r\n\0]/.test(s);
/**
 * Variables that belong to the agent itself: a stored value never replaces
 * them in the agent's environment, or the agent would run on another account.
 */
const AGENT_OWN = new Set(["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_HOME", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]);

/** What the relay sent for this machine, checked. `taken` holds the names already in use. */
export function localMcpOf(value: unknown, taken: Set<string> = new Set(RESERVED_NAMES)): LocalMcpRef[] {
  const out: LocalMcpRef[] = [];
  if (!Array.isArray(value)) return out;
  for (const v of value) {
    if (out.length >= LOCAL_SERVERS_MAX) break;
    if (!v || typeof v !== "object") continue;
    const command = typeof v.command === "string" ? v.command.trim() : "";
    if (!command || command.length > 200 || !NO_BREAK(command)) continue;
    const name = serverName(v.name, taken);
    if (!name) continue;
    const rawArgs: unknown[] = Array.isArray(v.args) ? v.args : [];
    // one unsound argument and the command would mean something else: the server is left out
    if (rawArgs.length > LOCAL_ARGS_MAX || rawArgs.some((a) => typeof a !== "string" || a.length > 500 || !NO_BREAK(a))) continue;
    const args = rawArgs as string[];
    const env: Record<string, string> = {};
    if (v.env && typeof v.env === "object" && !Array.isArray(v.env)) {
      let bad = false;
      for (const [k, val] of Object.entries(v.env as Record<string, unknown>)) {
        if (!ENV_NAME.test(k) || typeof val !== "string" || val.length > 4096 || !NO_BREAK(val)) {
          bad = true;
          break;
        }
        env[k] = val;
      }
      if (bad || Object.keys(env).length > LOCAL_ENV_MAX) continue;
    }
    taken.add(name);
    out.push({ name, command, args, ...(Object.keys(env).length ? { env } : {}) });
  }
  return out;
}

export interface PermissionServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Claude Code's `--mcp-config` file: the permission gate, one HTTP entry per tool server, and the machine's own stdio servers. */
export function claudeMcpConfig(gate: PermissionServer | null, servers: McpServerRef[], local: LocalMcpRef[] = []): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  if (gate) mcpServers.suprema = gate;
  for (const s of servers) mcpServers[s.name] = { type: "http", url: s.url, ...(Object.keys(s.headers ?? {}).length ? { headers: s.headers } : {}) };
  for (const l of local) mcpServers[l.name] = { type: "stdio", command: l.command, args: l.args, ...(l.env && Object.keys(l.env).length ? { env: l.env } : {}) };
  return { mcpServers };
}

const tomlString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Codex reads `mcp_servers.<name>` from its config or from `-c key=value` on
 * the command line. The token goes in through an environment variable
 * (`bearer_token_env_var`), so it is on no command line and in no file.
 * v4 T38: a server of the machine itself is named by `command` and `args`; the
 * variables it reads come from the agent's environment by name (`env_vars`),
 * except the agent's own, which a stored value never replaces.
 */
export function codexMcp(servers: McpServerRef[], local: LocalMcpRef[] = []): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  for (const s of servers) {
    args.push("-c", `mcp_servers.${s.name}.url=${tomlString(s.url)}`);
    const headers = s.headers ?? {};
    const auth = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
    const bearer = auth && /^Bearer\s+\S+$/i.test(headers[auth]) ? headers[auth].replace(/^Bearer\s+/i, "") : null;
    if (bearer && auth) {
      const varName = `SUPREMA_MCP_${s.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      env[varName] = bearer;
      args.push("-c", `mcp_servers.${s.name}.bearer_token_env_var=${tomlString(varName)}`);
    }
    const rest = Object.entries(headers).filter(([k]) => !(bearer && k === auth)).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`);
    if (rest.length) args.push("-c", `mcp_servers.${s.name}.http_headers={ ${rest.join(", ")} }`);
  }
  for (const l of local) {
    args.push("-c", `mcp_servers.${l.name}.command=${tomlString(l.command)}`);
    if (l.args.length) args.push("-c", `mcp_servers.${l.name}.args=[${l.args.map(tomlString).join(", ")}]`);
    const keys = Object.keys(l.env ?? {});
    if (keys.length) {
      args.push("-c", `mcp_servers.${l.name}.env_vars=[${keys.map(tomlString).join(", ")}]`);
      for (const k of keys) if (!AGENT_OWN.has(k)) env[k] = l.env![k];
    }
  }
  return { args, env };
}

/** What the Agent Client Protocol takes in `session/new`: one entry per tool server, then the machine's own. */
export function acpMcpServers(servers: McpServerRef[], local: LocalMcpRef[] = []): Array<{ name: string; url: string; headers?: Record<string, string> } | { name: string; command: string; args: string[]; env?: Record<string, string> }> {
  return [
    ...servers.map((s) => ({ name: s.name, url: s.url, ...(Object.keys(s.headers ?? {}).length ? { headers: s.headers } : {}) })),
    ...local.map((l) => ({ name: l.name, command: l.command, args: l.args, ...(l.env && Object.keys(l.env).length ? { env: l.env } : {}) })),
  ];
}
