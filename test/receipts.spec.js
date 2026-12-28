import { expect, it } from "vitest";
import { receiptsFor } from "../public/receipts.js";

it("keeps late pages with their receipt, counts only fully handled receipts and retains orphans", () => {
  const done = { outcome: "done" };
  const first = { position: 2, note: "", processed: done };
  const orphan = { position: 3, note: "Page 2 of Photo 1" };
  const last = { position: 4, note: "Page 2 of Photo 2\nTax included" };
  const photos = [first, orphan, last];
  expect(receiptsFor(photos)).toEqual([
    { first, pages: [first, last], state: "left" },
    { first: orphan, pages: [orphan], state: "left" },
  ]);
  last.processed = { outcome: "skipped" };
  expect(receiptsFor(photos)[0].state).toBe("skipped");
  last.processed = done;
  expect(receiptsFor(photos)[0].state).toBe("done");
});
