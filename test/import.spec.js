import { expect, it } from "vitest";
import { droppedFiles, pdfLayout } from "../public/import.js";

it("numbers mixed receipts in scan order even when split points were added backwards", () => {
  expect(pdfLayout(5, new Set([1, 4, 2]))).toEqual([
    { number: 1, receipt: 1, part: 1 },
    { number: 2, receipt: 2, part: 1 },
    { number: 3, receipt: 2, part: 2 },
    { number: 4, receipt: 3, part: 1 },
    { number: 5, receipt: 3, part: 2 },
  ]);
});

it("reads every directory chunk, including nested scans, without importing hidden or unrelated files", async () => {
  const file = (name) => ({ name, isFile: true, file: (resolve) => resolve({ name, type: "" }) });
  const folder = (name, ...chunks) => ({
    name, isDirectory: true,
    createReader: () => ({ readEntries: (resolve) => resolve(chunks.shift() ?? []) }),
  });
  const scans = folder("Receipts",
    [file("10.jpg"), file(".private.pdf"), file("list.csv")],
    [file("2.PDF"), folder("Week 2", [file("scan.png")])],
  );
  const files = await droppedFiles({ items: [{ webkitGetAsEntry: () => scans }] });
  expect(files.map((f) => f.name)).toEqual(["2.PDF", "10.jpg", "scan.png"]);
});
