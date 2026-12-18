import { describe, expect, it } from "vitest";
// Importing the module also proves it loads without side effects (no file reads at import time).
import { extractText } from "../historyLoader.js";

describe("historyLoader.extractText", () => {
  it("returns plain string content unchanged", () => {
    expect(extractText("hello")).toBe("hello");
  });

  it("joins the text parts of a pi content array and skips non-text parts", () => {
    expect(
      extractText([
        { type: "text", text: "Pull " },
        { type: "toolCall", id: "t1", name: "bash" },
        { type: "text", text: "request" },
      ]),
    ).toBe("Pull request");
  });

  it("accepts plain strings inside a content array", () => {
    expect(extractText(["a", { type: "text", text: "b" }])).toBe("ab");
  });

  it("reads text from an object with a text field", () => {
    expect(extractText({ text: "from object" })).toBe("from object");
  });

  it("returns an empty string when there is no text", () => {
    expect(extractText(undefined)).toBe("");
    expect(extractText({ type: "image" })).toBe("");
    expect(extractText([{ type: "toolCall", id: "t1", name: "bash" }])).toBe("");
  });
});
