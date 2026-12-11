import { expect, it, vi } from "vitest";
import { preparePhoto, PhotoReadError } from "../public/prepare.js";

it("releases the queue when a provider stops sending bytes", async () => {
  vi.useFakeTimers();
  try {
    const stalled = { size: 1, stream: () => new ReadableStream() };
    const failed = expect(preparePhoto(stalled, () => {})).rejects.toThrow(PhotoReadError);
    await vi.advanceTimersByTimeAsync(60_000);
    await failed;
  } finally {
    vi.useRealTimers();
  }
});

it("reports bytes read, preserves SHA-256 and prepares only one file at a time", async () => {
  const file = { size: 3, stream: () => new ReadableStream({ start(c) {
    c.enqueue(new Uint8Array([97]));
    c.enqueue(new Uint8Array([98, 99]));
    c.close();
  } }) };
  const events = [];
  const hashes = await Promise.all(["a", "b"].map((id) => preparePhoto(file, (n) => events.push(id + n))));
  expect(events).toEqual(["a0", "a1", "a3", "b0", "b1", "b3"]);
  expect(hashes[0]).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

it("rejects unreadable and truncated files without blocking subsequent picks", async () => {
  const noop = () => {};
  await expect(preparePhoto({ size: 1, stream() { throw new Error("offline"); } }, noop)).rejects.toThrow(PhotoReadError);
  await expect(preparePhoto({ size: 2, stream: () => new Blob(["x"]).stream() }, noop)).rejects.toThrow(/Download/);
  await expect(preparePhoto(new Blob([]), noop)).rejects.toThrow(PhotoReadError);
  await expect(preparePhoto(new Blob(["x"]), noop)).resolves.toHaveLength(64);
});
