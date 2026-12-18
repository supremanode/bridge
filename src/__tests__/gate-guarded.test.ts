import { describe, expect, it } from "vitest";
import { guardedAction } from "../../gate.mjs";

// audit-S10: how the bridge gate reads a `git push`. Before, a quoted or escaped ref named main
// without asking ("main", 'main', m"ain"), and a refspec the parser could not read passed as
// "another branch".
const LIST = { actions: ["push_main", "deploy", "delete"], spendOverCredits: 0 };
const action = (command: string) => guardedAction(LIST, "bash", { command });

/** The ways a shell can spell `main` in a refspec. */
const MAIN = ['"main"', "'main'", "$'main'", '$"main"', 'm"ain"', "m'ain'", "m\\ain", "ma'in", '"ma"in"', "MAIN"];

describe("a push to main or master asks, however the ref is spelled (audit-S10)", () => {
  it.each(MAIN)("destination %s", (ref) => {
    expect(action(`git push origin HEAD:${ref}`)).toBe("push_main");
    expect(action(`git push origin ${ref}`)).toBe("push_main");
  });
  it.each(MAIN)("destination %s", (ref) => {
    expect(action(`git push origin ${ref.replace(/main/i, "master")}`)).toBe("push_main");
  });
  it("also behind sudo, an env assignment and git's own options", () => {
    expect(action('sudo git -C "/w/repo" push origin "main"')).toBe("push_main");
    expect(action('GIT_TOKEN=x git push origin "main"')).toBe("push_main");
  });
  it("a quote cannot hide a force push to main or a delete either", () => {
    expect(action('git push --force origin "main"')).toBe("push_main");
    expect(action('git push origin --delete "main"')).toBe("delete");
    expect(action("git push origin :'main'")).toBe("delete");
  });
});

describe("a push whose refs cannot be read asks as push_main (audit-S10)", () => {
  it.each([
    "git push origin HEAD:$BRANCH",
    "git push origin HEAD:${TARGET}",
    "git push origin HEAD:`cat branch`",
    "git push origin HEAD:$(cat branch)",
    "git push origin 'HEAD:*'",
    "git push origin HEAD:refs/heads/ma*",
    "git push origin HEAD:",
    "git push https://user:pw@github.com/org/repo.git feature",
  ])("%s", (command) => {
    expect(action(command)).toBe("push_main");
  });
});

describe("a push to another branch still does not ask (audit-S10)", () => {
  it.each([
    "git push origin feature",
    "git push origin HEAD:feature",
    "git push -u origin suprema/1734338000-task-9",
    'git push origin "feature"',
    "git push origin HEAD:refs/heads/release-1.2",
    "git push --force origin feature",
    "git push https://github.com/org/repo.git feature",
    "git push origin feature:feature",
  ])("%s", (command) => {
    expect(action(command)).toBeNull();
  });
  it("a push that names nothing asks, as before", () => {
    expect(action("git push")).toBe("push_main");
    expect(action("git push origin")).toBe("push_main");
    expect(action("git push --all origin")).toBe("push_main");
  });
});
