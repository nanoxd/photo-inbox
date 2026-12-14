import { expect, it } from "vitest";
import { heroFor } from "../public/hero.js";

const image = () => ({ dataset: {} });

it("keeps the photo on screen when redrawing the same photo, so it does not download again", () => {
  const onScreen = heroFor(null, "a", image);
  expect(heroFor(onScreen, "a", () => expect.unreachable("made a new image of the same photo"))).toBe(onScreen);
});

it("makes a new image when the screen switches to another photo", () => {
  const onScreen = heroFor(null, "a", image);
  const next = heroFor(onScreen, "b", image);
  expect(next).not.toBe(onScreen);
  expect(next.dataset.photo).toBe("b");
});
