/**
 * v4 T34 — did this run stop because the agent's plan ran out?
 *
 * The patterns come from research/agent-usage-signals.md (v4 T30): what each
 * coding agent prints when its five-hour or weekly window is used up. This is
 * a text match on what the harness said, so it is deliberately narrow: a
 * timeout, a missing command or a crashed tool must never look like a limit,
 * because the relay would then spend the user's credits on a continuation.
 */

export interface LimitInput {
  /** The harness id that ran (claude-code, codex, …), when known. */
  harness?: string | null;
  /** What the harness reported as the error, when it failed. */
  error?: string | null;
  /** The harness's output, when there was no separate error text. */
  answer?: string | null;
  /** The process exit code, when the runner saw one. */
  exitCode?: number | null;
}

export interface LimitHit {
  hit: true;
  /** Which pattern matched, for the bridge log ("usage_limit_reached"). */
  which: string;
}

/** Each pattern is a full run: what the agent prints is JSON or a known sentence. */
const PATTERNS: Array<{ harness: string | null; which: string; re: RegExp }> = [
  // Claude Code (headless stream-json, session log)
  { harness: "claude-code", which: "usage_limit_reached", re: /\busage_limit_reached\b/ },
  { harness: "claude-code", which: "api_error_429", re: /"api_error_status"\s*:\s*429\b/ },
  { harness: "claude-code", which: "five_hour_limit", re: /hit your (?:5-hour|weekly|7-day) limit/i },
  { harness: "claude-code", which: "out_of_credits", re: /out of usage credits/i },
  // Codex CLI (rollout / stderr)
  { harness: "codex", which: "UsageLimitReached", re: /\bUsageLimit(?:Reached|Exceeded)Error?\b/ },
  { harness: "codex", which: "codex_usage_limit", re: /usage limit reached|You've hit your usage limit/i },
  // Gemini CLI (exit 146 with a JSON error on stderr)
  { harness: "gemini", which: "credits_depleted", re: /prepayment credits are depleted/ },
  { harness: "gemini", which: "code_402", re: /"code"\s*:\s*402\b/ },
  // Any harness: the provider's own words.
  { harness: null, which: "rate_limit_error", re: /\brate_limit_error\b/ },
  { harness: null, which: "http_429", re: /\b429\b[^\n]{0,40}(?:too many requests|rate[\s_-]?limit|quota|usage[\s_-]?limit)|(?:too many requests|rate[\s_-]?limit|quota exceeded|usage limit)[^\n]{0,40}\b429\b/i },
  { harness: null, which: "quota_exceeded", re: /\bquota exceeded\b|\bresource exhausted\b/i },
];

/** Texts that look like a limit but are not one. */
const NOT_A_LIMIT = /\bcommand not found\b|\bENOENT\b|\bETIMEDOUT\b|\bECONNREFUSED\b|timed out after|not recognized as (?:the name of )?(?:a|an internal or external) command/i;

/** The Gemini CLI exits with 146 when it stops on its plan. */
const GEMINI_LIMIT_EXIT = 146;

/** The limit patterns are looked for in the error first, then in the answer. */
export function limitHitOf(input: LimitInput): LimitHit | null {
  const harness = input.harness ? String(input.harness) : null;
  const texts = [input.error, input.answer]
    .filter((t): t is string => typeof t === "string" && t.trim() !== "")
    .map((t) => t.slice(-8_000));
  for (const text of texts) {
    if (NOT_A_LIMIT.test(text) && !/\busage_limit_reached\b|\bUsageLimitReached/.test(text)) continue;
    for (const p of PATTERNS) {
      if (p.harness && p.harness !== harness) continue;
      if (p.re.test(text)) return { hit: true, which: p.which };
    }
  }
  if (harness === "gemini" && input.exitCode === GEMINI_LIMIT_EXIT) return { hit: true, which: "exit_146" };
  return null;
}

/** One line for the bridge log and for the relay's own record. */
export function limitLine(hit: LimitHit, harness?: string | null): string {
  return `${harness ?? "agent"} stopped on its plan limit (${hit.which})`;
}
