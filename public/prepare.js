export class PhotoReadError extends Error {}

// Web Crypto needs contiguous input. Fill one buffer directly from the provider
// and serialize reads so parallel PUTs don't also mean parallel full-file hashes.
let previous = Promise.resolve();
export function preparePhoto(file, progress) {
  const task = previous.then(async () => {
    if (file.size > 100 * 1024 * 1024) throw new PhotoReadError("Over 100 MiB. Select a smaller copy.");
    const bytes = new Uint8Array(file.size);
    let offset = 0;
    let timer;
    progress(0);
    try {
      const reader = file.stream().getReader();
      while (offset < file.size) {
        // Don't let a cloud provider that stops responding block the rest of the batch.
        timer = setTimeout(() => reader.cancel().catch(() => {}), 60_000);
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) break;
        bytes.set(value, offset);
        offset += value.length;
        progress(offset);
      }
      if (!offset || offset !== file.size) throw new Error("Incomplete file");
    } catch {
      throw new PhotoReadError("Can’t read this photo. Download it to your device, discard this upload and select the saved copy.");
    } finally {
      clearTimeout(timer);
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });
  previous = task.catch(() => {});
  return task;
}
