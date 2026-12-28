import { normalizeContentType } from "./formats.js";
import { PhotoReadError } from "./prepare.js";

export const isPdf = (file) => file.type === "application/pdf" || /\.pdf$/i.test(file.name);

// Read the drag data synchronously: the browser protects it again once drop returns.
export async function droppedFiles(transfer) {
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.());
  if (!entries.some((entry) => entry?.isDirectory)) return [...transfer.files];
  const files = [];
  async function visit(entry) {
    if (entry.name.startsWith(".")) return;
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      if (isPdf(file) || normalizeContentType(file.type, file.name)) files.push(file);
      return;
    }
    const reader = entry.createReader();
    // Chromium returns directories in chunks of at most 100 entries.
    const children = [];
    while (true) {
      const chunk = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!chunk.length) break;
      children.push(...chunk);
    }
    children.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    for (const child of children) await visit(child);
  }
  for (const entry of entries) if (entry) await visit(entry);
  return files;
}

export async function renderPage(pdf, number, canvas, edge) {
  const page = await pdf.getPage(number);
  try {
    const size = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: edge / Math.max(size.width, size.height) });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
  } finally {
    page.cleanup();
  }
}

// Both the preview and the upload follow PDF order, not the order of the user's edits.
export function pdfLayout(count, starts) {
  let receipt = 0;
  let part = 0;
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    if (starts.has(number)) {
      receipt++;
      part = 0;
    }
    return { number, receipt, part: ++part };
  });
}

// Only the rendered JPEGs leave the browser. Keep just one full-size page in memory.
export async function* pdfPages(file, digest, chooseStarts, progress) {
  const { getDocument, GlobalWorkerOptions } = await import("./pdfjs/build/pdf.min.mjs");
  GlobalWorkerOptions.workerSrc = "/pdfjs/build/pdf.worker.min.mjs";
  const task = getDocument({
    data: await file.arrayBuffer(),
    cMapUrl: "/pdfjs/cmaps/",
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
    stopAtErrors: true,
  });
  const canvas = document.createElement("canvas");
  try {
    const pdf = await task.promise;
    const starts = pdf.numPages === 1 ? new Set([1]) : await chooseStarts(pdf);
    if (!starts) return;
    for (const { number: i, part } of pdfLayout(pdf.numPages, starts)) {
      progress(i, pdf.numPages);
      await renderPage(pdf, i, canvas, 2048);
      const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.94));
      if (!jpeg) throw new Error("Encoding failed");
      // A repeated scan (even a blank back) must not collapse into another page
      // under byte deduplication. The server strips JPEG comments from previews.
      const clientId = `pdf_${digest}_${i}`;
      const comment = new Uint8Array([0xff, 0xfe, 0, clientId.length + 2]);
      const name = `${file.name.replace(/\.pdf$/i, "")}-page-${i}.jpg`;
      const image = new File([jpeg.slice(0, 2), comment, clientId, jpeg.slice(2)], name, { type: "image/jpeg" });
      yield { image, clientId, startsReceipt: part === 1 };
    }
  } catch (error) {
    if (error instanceof PhotoReadError) throw error;
    throw new PhotoReadError(error.name === "PasswordException"
      ? "Password-protected PDF. Choose an unlocked copy."
      : "Can’t read this PDF. Export it again or choose page images.");
  } finally {
    canvas.width = canvas.height = 0;
    await task.destroy();
  }
}
