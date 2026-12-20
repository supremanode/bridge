/** Block S04: a model line in front of a message switches a live pi window before the text is delivered. */
import { describe, expect, it, vi } from "vitest";
import { MODEL_PREFIX, parseModel, switchModel, withModel } from "../../model.mjs";

const ctxWith = (current: { provider: string; id: string } | null, known: Array<{ provider: string; id: string }>) => ({
  model: current,
  modelRegistry: { find: (p: string, id: string) => known.find((k) => k.provider === p && k.id === id) ?? null },
});

describe("the model line", () => {
  it("goes in front of the text and comes off again, with the text untouched", () => {
    const wired = withModel("fix the build\nplease", "zai/glm-5.3-flash");
    expect(wired).toBe(`${MODEL_PREFIX} zai/glm-5.3-flash\nfix the build\nplease`);
    expect(parseModel(wired)).toEqual({ model: "zai/glm-5.3-flash", text: "fix the build\nplease" });
    expect(parseModel("plain text")).toEqual({ model: null, text: "plain text" });
  });

  it("a model that is not provider/id text is never added, and a bad one in a message is dropped but the text stays", () => {
    expect(withModel("hi", "no-slash")).toBe("hi");
    expect(withModel("hi", "a/b c")).toBe("hi");
    expect(withModel("hi", undefined)).toBe("hi");
    expect(parseModel(`${MODEL_PREFIX} bad model\nhi`)).toEqual({ model: null, text: "hi" });
  });
});

describe("switching the window", () => {
  const known = [{ provider: "zai", id: "glm-5.3-flash" }, { provider: "zai", id: "glm-5.4" }];

  it("a model the window is not on is set once", async () => {
    const pi = { setModel: vi.fn(async () => true) };
    const note = await switchModel(pi, ctxWith({ provider: "zai", id: "glm-5.4" }, known), "zai/glm-5.3-flash");
    expect(pi.setModel).toHaveBeenCalledTimes(1);
    expect(pi.setModel).toHaveBeenCalledWith(known[0]);
    expect(note).toBe("switched to zai/glm-5.3-flash");
  });

  it("the model it is already on is not set again", async () => {
    const pi = { setModel: vi.fn(async () => true) };
    expect(await switchModel(pi, ctxWith({ provider: "zai", id: "glm-5.4" }, known), "zai/glm-5.4")).toBe("already on that model");
    expect(pi.setModel).not.toHaveBeenCalled();
  });

  it("an unknown model, a missing sign-in and a throw each give a note and never reject", async () => {
    const pi = { setModel: vi.fn(async () => false) };
    expect(await switchModel(pi, ctxWith(null, known), "x/none")).toMatch(/does not know/);
    expect(await switchModel(pi, ctxWith(null, known), "zai/glm-5.4")).toMatch(/no sign-in/);
    const boom = { setModel: vi.fn(async () => { throw new Error("broken"); }) };
    expect(await switchModel(boom, ctxWith(null, known), "zai/glm-5.4")).toMatch(/could not switch.*broken/);
    expect(await switchModel(pi, null, "zai/glm-5.4")).toMatch(/does not know/);
    expect(await switchModel(pi, ctxWith(null, known), null)).toBe("no model asked");
  });
});
