import { expect, it } from "vitest";
import { uploadRows } from "../public/upload-rows.js";

it("keeps rows in the order the files were chosen as they finish", () => {
  const [a, b, c] = [{ state: "uploading" }, { state: "done" }, { state: "uploading" }];
  // The middle file finished first; it stays between the other two instead of moving to the end.
  expect(uploadRows([a, b, c])).toEqual([a, b, c]);
});

it("shows every unfinished file and only the last three finished ones", () => {
  const files = [{ state: "done" }, { state: "failed" }, { state: "done" }, { state: "done" }, { state: "done" }];
  expect(uploadRows(files)).toEqual(files.slice(1));
});
