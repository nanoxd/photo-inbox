import { afterEach, expect, it, vi } from "vitest";
import { watchUpload } from "../public/upload-timeout.js";

afterEach(() => vi.useRealTimers());

it("allows slow uploads but stops a stalled PUT even if progress repeats", () => {
  vi.useFakeTimers();
  const xhr = Object.assign(new EventTarget(), { upload: new EventTarget(), abort: vi.fn() });
  watchUpload(xhr);
  const progress = () => xhr.upload.dispatchEvent(Object.assign(new Event("progress"), { loaded: 50 }));
  vi.advanceTimersByTime(50_000);
  progress();
  vi.advanceTimersByTime(50_000);
  progress();
  expect(xhr.abort).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10_000);
  expect(xhr.abort).toHaveBeenCalledOnce();
});

it("stops watching when the request finishes", () => {
  vi.useFakeTimers();
  const xhr = Object.assign(new EventTarget(), { upload: new EventTarget(), abort: vi.fn() });
  watchUpload(xhr);
  xhr.dispatchEvent(new Event("loadend"));
  vi.advanceTimersByTime(60_000);
  expect(xhr.abort).not.toHaveBeenCalled();
});
