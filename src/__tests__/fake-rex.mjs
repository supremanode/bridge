/**
 * A fake `rex` command line for the bridge's tests (v4 Block I02). Rex is not
 * installed on the machine the source was built on, so this speaks the shape
 * the bridge assumes (research/herdr-rex-sessions-2026-12-18.md says which
 * parts are documented and which are assumed).
 *
 * Every call reads `<FAKE_REX_HOME>/state.json` and appends its arguments to
 * `<FAKE_REX_HOME>/calls.jsonl`. State:
 *   whoami      what `rex whoami` prints
 *   lsBlocks    true: `rex ls --json` carries each session's blocks; false: they
 *               come from `rex window ls -s <session> --json`
 *   sessions    [{ session_id, label, windows: [{ label, blocks: [block] }] }]
 *   block       { block_id, label?, cwd?, records: [{ state, kind?, app?, msg? }],
 *                 screen?: string, exits?: { call | capture | send: exitCode } }
 *   settle      { working?: records, to: state, afterMs }: `send-key ... enter`
 *               makes the block report `working`, then `to` after `afterMs`
 * Commands with `-s <session> -b <block>` exit 3 when the target is unknown.
 * `hang` never answers (for the timeout).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.FAKE_REX_HOME;
if (!home) { console.error("FAKE_REX_HOME is not set"); process.exit(2); }
const statePath = join(home, "state.json");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
appendFileSync(join(home, "calls.jsonl"), `${JSON.stringify(args)}\n`);
const save = () => writeFileSync(statePath, JSON.stringify(state));
const out = (value) => { process.stdout.write(typeof value === "string" ? value : `${JSON.stringify(value)}\n`); };

const allBlocks = () => state.sessions.flatMap((s) => (s.windows ?? []).flatMap((w) => (w.blocks ?? []).map((b) => ({ session: s, block: b }))));
function target(list) {
  const at = list.indexOf("-b");
  const id = at >= 0 ? list[at + 1] : "";
  return allBlocks().find(({ block }) => block.block_id === id || (id.length >= 4 && block.block_id.replace(/[^0-9a-fA-F]/g, "").endsWith(id.replace(/[^0-9a-fA-F]/g, ""))));
}
const blocksOf = (s) => (s.windows ?? []).flatMap((w) => w.blocks ?? []).map(({ records, screen, ...rest }) => rest);
const recordsNow = (block) => {
  if (block.settles && Date.now() >= block.settles.at) { block.records = block.settles.records; delete block.settles; save(); }
  return block.records ?? [];
};

if (args[0] === "hang") { setInterval(() => {}, 1 << 30); await new Promise(() => {}); } // kept alive until the caller gives up
else if (args[0] === "whoami") out(state.whoami);
else if (args[0] === "ls" && args[1] === "--json") {
  out({ sessions: state.sessions.map((s) => ({ session_id: s.session_id, label: s.label, ...(state.lsBlocks ? { blocks: blocksOf(s) } : {}) })) });
} else if (args[0] === "window" && args[1] === "ls") {
  const at = args.indexOf("-s");
  const session = state.sessions.find((s) => s.session_id === args[at + 1]);
  if (!session) { console.error("target not found"); process.exit(3); }
  out({ windows: (session.windows ?? []).map((w) => ({ label: w.label, blocks: blocksOf({ windows: [w] }) })) });
} else if (args[0] === "block" && args[1] === "call" && args.includes("program_status")) {
  const t = target(args);
  if (!t) { console.error("target not found"); process.exit(3); }
  if (t.block.exits?.call) { console.error("status failed"); process.exit(t.block.exits.call); }
  out({ records: recordsNow(t.block) });
} else if (args[0] === "capture") {
  const t = target(args);
  if (!t) { console.error("target not found"); process.exit(3); }
  if (t.block.exits?.capture) { console.error("capture failed"); process.exit(t.block.exits.capture); }
  out(t.block.screen ?? "");
} else if (args[0] === "send") {
  const t = target(args);
  if (!t) { console.error("target not found"); process.exit(3); }
  if (t.block.exits?.send) { console.error("send failed"); process.exit(t.block.exits.send); }
} else if (args[0] === "send-key") {
  const t = target(args);
  if (!t) { console.error("target not found"); process.exit(3); }
  const key = args[args.indexOf("-b") + 2];
  if (key === "enter" && state.settle) {
    t.block.records = state.settle.working ?? [{ state: "working", app: t.block.records?.[0]?.app }];
    t.block.settles = { at: Date.now() + (state.settle.afterMs ?? 60), records: [{ state: state.settle.to, app: t.block.records?.[0]?.app }] };
    save();
  }
} else { console.error(`unknown command: ${args.join(" ")}`); process.exit(2); }
