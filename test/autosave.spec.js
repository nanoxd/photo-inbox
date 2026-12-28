import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autosaver } from "../public/autosave.js";

/** A save function whose calls each wait until the test settles them. */
function fakeServer() {
  const calls = [];
  const save = vi.fn((key, value, options) => new Promise((resolve, reject) => calls.push({ key, value, options, resolve, reject })));
  return { save, calls };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("autosave", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("saves once typing stops, not on every keystroke", async () => {
    const { save, calls } = fakeServer();
    const notes = autosaver(save, { delay: 800 });
    notes.edit("a", "T", "");
    await vi.advanceTimersByTimeAsync(500);
    notes.edit("a", "Th", "");
    await vi.advanceTimersByTimeAsync(500);
    notes.edit("a", "The", "");
    await vi.advanceTimersByTimeAsync(799);
    expect(save).not.toHaveBeenCalled();
    expect(notes.status("a").state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.map((c) => c.value)).toEqual(["The"]);
    expect(notes.status("a").state).toBe("saving");
    calls[0].resolve();
    await settle();
    expect(notes.status("a").state).toBe("saved");
    expect(notes.draft("a")).toBeUndefined();
  });

  it("saves at once on flush, with the options given, and skips a field with nothing new", async () => {
    const { save, calls } = fakeServer();
    const notes = autosaver(save);
    notes.edit("a", "left one", "");
    notes.edit("b", "same", "same");
    const flushed = notes.flushAll({ keepalive: true });
    expect(calls.map((c) => [c.key, c.value, c.options])).toEqual([["a", "left one", { keepalive: true }]]);
    calls[0].resolve();
    await flushed;
    // The timer from the edit does not save it a second time.
    await vi.advanceTimersByTimeAsync(5000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("saves text typed during a save right after it, so the last text wins", async () => {
    const { save, calls } = fakeServer();
    const notes = autosaver(save, { delay: 800 });
    notes.edit("a", "gift", "");
    await vi.advanceTimersByTimeAsync(800);
    notes.edit("a", "gift left", "");
    await vi.advanceTimersByTimeAsync(800);
    // Never two saves of one field at the same time.
    expect(calls.length).toBe(1);
    expect(notes.draft("a")).toBe("gift left");
    let finished = false;
    const flushed = notes.flush("a").then(() => { finished = true; });
    calls[0].resolve();
    await settle();
    expect(calls.map((c) => c.value)).toEqual(["gift", "gift left"]);
    expect(notes.status("a").state).toBe("saving");
    expect(finished).toBe(false);
    calls[1].resolve();
    await flushed;
    expect(notes.status("a").state).toBe("saved");
    expect(notes.draft("a")).toBeUndefined();
  });

  it("keeps the text after a failed save and saves it on the next try", async () => {
    const { save, calls } = fakeServer();
    const changes = [];
    const notes = autosaver(save, { onChange: (key) => changes.push(notes.status(key).state) });
    notes.edit("a", "left one", "");
    notes.flush("a");
    calls[0].reject(new Error("Network error"));
    await settle();
    expect(notes.status("a")).toEqual({ state: "error", error: new Error("Network error") });
    expect(notes.draft("a")).toBe("left one");
    expect(notes.failed()).toBe(true);
    expect(changes).toEqual(["pending", "saving", "error"]);

    notes.flush("a");
    expect(calls.map((c) => c.value)).toEqual(["left one", "left one"]);
    calls[1].resolve();
    await settle();
    expect(notes.status("a").state).toBe("saved");
    expect(notes.failed()).toBe(false);
  });

  it("drops the draft when the text goes back to the saved value, unless a save is in flight", async () => {
    const { save, calls } = fakeServer();
    const notes = autosaver(save, { delay: 800 });
    notes.edit("a", "oops", "kept");
    notes.edit("a", "kept", "kept");
    await vi.advanceTimersByTimeAsync(5000);
    expect(save).not.toHaveBeenCalled();
    expect(notes.draft("a")).toBeUndefined();

    // Here the server is about to hold "oops", so "kept" has to be saved again after it.
    notes.edit("a", "oops", "kept");
    notes.flush("a");
    notes.edit("a", "kept", "kept");
    calls[0].resolve();
    await vi.advanceTimersByTimeAsync(800);
    expect(calls.map((c) => c.value)).toEqual(["oops", "kept"]);
  });
});
