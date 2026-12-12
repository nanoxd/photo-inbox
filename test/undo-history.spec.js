import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUndoAfterTyping } from "../public/undo-history.js";

/** A document with just enough DOM for the helper: elements match by tag and type, and frames added to the body are counted. */
function fakeDocument() {
  const listeners = [];
  const doc = {
    activeElement: null,
    framesAdded: 0,
    body: { append: (node) => node.tagName === "iframe" && doc.framesAdded++ },
    createElement: (tagName) => ({ tagName, remove() {} }),
    addEventListener: (type, fn) => type === "focusout" && listeners.push(fn),
    /** Moves focus from `from` to `to`, firing focusout while focus is still leaving, as browsers do. */
    moveFocus(from, to) {
      for (const fn of listeners) fn({ target: from });
      doc.activeElement = to;
    },
  };
  return doc;
}
const element = (tag, type = "") => ({
  matches: (selector) =>
    selector.split(/,\s*(?![^(]*\))/).some((part) => {
      const [, name, excluded = ""] = part.match(/^(\w+)(?::not\((.*)\))?$/);
      return name === tag && !excluded.split(/,\s*/).includes(`[type=${type}]`);
    }),
});

describe("clearUndoAfterTyping", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const note = element("textarea");
  const title = element("input", "text");
  const body = element("body");

  it("clears the undo history when focus leaves a text field for the page", async () => {
    const doc = fakeDocument();
    clearUndoAfterTyping(doc);
    doc.moveFocus(note, body);
    await vi.runAllTimersAsync();
    expect(doc.framesAdded).toBe(1);
  });

  it("keeps it while focus moves to another text field, or the focused note is redrawn", async () => {
    const doc = fakeDocument();
    clearUndoAfterTyping(doc);
    doc.moveFocus(title, note);
    doc.moveFocus(note, element("textarea"));
    await vi.runAllTimersAsync();
    expect(doc.framesAdded).toBe(0);
  });

  it("ignores focus leaving controls nobody types in", async () => {
    const doc = fakeDocument();
    clearUndoAfterTyping(doc);
    doc.moveFocus(element("input", "checkbox"), body);
    doc.moveFocus(element("button"), body);
    await vi.runAllTimersAsync();
    expect(doc.framesAdded).toBe(0);
  });
});
