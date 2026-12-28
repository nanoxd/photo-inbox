// Continuations can arrive long after the first photo. Never hide an orphaned page.
export const pageNote = /^Page (\d+) of Photo (\d+)(?:\n|$)/;

export function receiptsFor(photos) {
  const groups = new Map();
  for (const photo of photos) {
    const match = pageNote.exec(photo.note);
    const parent = match && groups.get(Number(match[2]));
    if (parent) parent.pages.push(photo);
    else groups.set(photo.position, { first: photo, pages: [photo] });
  }
  return [...groups.values()].map(({ first, pages }) => ({
    first,
    pages,
    state: pages.some((p) => !p.processed) ? "left" : pages.some((p) => p.processed.outcome === "skipped") ? "skipped" : "done",
  }));
}
