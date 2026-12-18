/**
 * v4 T33 — the credential an agent runs with, on the bridge.
 *
 * The relay names the agent's choice on every task it hands out:
 * - `own_login`: the machine's own sign-in. No provider key may reach the
 *   agent, not even one that happens to be in this bridge's environment, so
 *   the keys are taken away for the run and put back afterwards.
 * - `byok`: the relay injected the user's key into this task (the existing
 *   task-scoped path). When no key came, the agent uses what the machine has.
 * - `credits`: managed agents on the relay; nothing happens here.
 */

/** Every env var a provider key is injected as (see `byokEnvFor` in index.ts). */
export const PROVIDER_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "ZAI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
];

export type PrevEnv = Record<string, string | undefined>;
export type EnvLike = Record<string, string | undefined>;

/** Takes every provider key out of `env`; the result is what `restoreEnv` needs. */
export function takeProviderKeys(env: EnvLike, list: string[] = PROVIDER_ENV_VARS): PrevEnv {
  const prev: PrevEnv = {};
  for (const k of list) {
    prev[k] = env[k];
    delete env[k];
  }
  return prev;
}

/** Puts back what `takeProviderKeys` took (and what a BYOK injection replaced). */
export function restoreEnv(prev: PrevEnv, env: EnvLike): void {
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
}

/** What the choice means for this run; the bridge says it in its log. */
export function credentialLine(
  credential: { source?: string; label?: string; keyMissing?: boolean } | undefined,
  injected: boolean,
): string | null {
  if (credential?.source === "own_login") {
    return injected
      ? `🔑 credential: ${credential.label ?? "own login"} was asked for, but a key came with this task and was used`
      : `🔑 credential: this machine's own login (${credential.label ?? ""})`;
  }
  if (credential?.source === "byok" && credential.keyMissing) {
    return `🔑 credential: ${credential.label ?? "my key"} — no key came with this task; the agent uses what this machine has`;
  }
  return null;
}

/** True when the agent must run without any provider key from this environment. */
export function wantsOwnLogin(credential: { source?: string } | undefined, injected: boolean): boolean {
  return credential?.source === "own_login" && !injected;
}

/** v4 L04: the env var a provider's own CLI reads its login from. Gemini is left out: no variable is known, so it uses the machine's login. */
export const LOGIN_ENV: Record<string, string> = { "claude-code": "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

/**
 * v4 L04: what a subscription credential changes for this run. The relay names the login path only on the
 * machine it belongs to (`loginPath` null and `wrongMachine` true elsewhere). Returns the env to set, or
 * null with the reason, in which case the agent uses what this machine has. `~/` is the home folder.
 */
export function subscriptionEnv(
  credential: { source?: string; loginPath?: string | null; wrongMachine?: boolean; label?: string } | undefined,
  harness: string,
  home: string,
  isDir: (path: string) => boolean,
): { env: Record<string, string> } | { env: null; why: string } | null {
  if (credential?.source !== "subscription") return null;
  const name = credential.label ?? "subscription";
  if (credential.wrongMachine || !credential.loginPath) return { env: null, why: `${name} is another machine's login, so this machine's own login is used` };
  const key = LOGIN_ENV[harness];
  if (!key) return { env: null, why: `${name}: ${harness} has no login folder setting, so this machine's own login is used` };
  const raw = credential.loginPath.trim();
  const path = raw === "~" ? home : raw.startsWith("~/") ? `${home}/${raw.slice(2)}` : raw;
  if (!path.startsWith("/") || path.split("/").includes("..")) return { env: null, why: `${name}: the login path must be a full path, so this machine's own login is used` };
  if (!isDir(path)) return { env: null, why: `${name}: ${path} is not a folder on this machine, so this machine's own login is used` };
  return { env: { [key]: path } };
}
