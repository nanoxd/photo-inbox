import { describe, expect, it } from "vitest";
import { confirmsName, deleteSummary } from "../public/confirm-name.js";

describe("confirmsName", () => {
  it("accepts the exact name, ignoring spaces around it", () => {
    expect(confirmsName("  Garage donations ", "Garage donations")).toBe(true);
  });

  it("rejects another case, a prefix, or nothing", () => {
    expect(confirmsName("garage donations", "Garage donations")).toBe(false);
    expect(confirmsName("Garage", "Garage donations")).toBe(false);
    expect(confirmsName("", "Garage donations")).toBe(false);
  });
});

describe("deleteSummary", () => {
  it("counts photos and links, leaving out links when there are none", () => {
    expect(deleteSummary(5, 2)).toBe("This deletes 5 photos and 2 agent links for good. Type the batch name to confirm.");
    expect(deleteSummary(1, 0)).toBe("This deletes 1 photo for good. Type the batch name to confirm.");
  });
});
