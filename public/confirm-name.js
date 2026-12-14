// Deleting a batch cannot be undone, so it waits until its name is typed exactly (case included); spaces around it don't count.
export const confirmsName = (typed, title) => typed.trim() === title.trim();

/** "This deletes 5 photos and 2 agent links for good." */
export function deleteSummary(photos, links) {
  const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return `This deletes ${count(photos, "photo")}${links ? ` and ${count(links, "agent link")}` : ""} for good. Type the batch name to confirm.`;
}
