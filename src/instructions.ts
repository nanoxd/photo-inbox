/**
 * Plain-text instructions for an agent handed a link: what the link allows and
 * how to work through the batch. Served at the link's root and returned when
 * the link is created, so the owner can paste it to an agent as is.
 */
export function agentInstructions(manifestUrl: string, access: { canMarkProcessed: boolean; includeOriginals: boolean; expiresAt: string }) {
  const lines = [
    "Photo Inbox agent link",
    "",
    `Manifest (JSON): ${manifestUrl}`,
    `Compact manifest, smaller for a model's context: ${manifestUrl}?compact=1 (URLs are given once as templates; replace {id} with an image id).`,
    `This link expires at ${access.expiresAt}. It ${access.canMarkProcessed ? "can read the batch and mark photos processed" : "is read-only"}; it cannot upload, delete or move photos.`,
    "",
    "How to work through the batch:",
    "1. GET the manifest. batch.notes says what the people on the batch want done. images lists the photos in upload order; key on images[].id. A photo's note, when not empty, is their context for that one photo; follow it along with batch.notes.",
    "2. Skip photos whose processed is not null: someone already handled them. For a large batch, GET the manifest with ?processed=false&limit=50 and follow next until it is null.",
    "3. For each remaining photo, GET image.url: a JPEG up to 2048px with location metadata removed. Name saved files by id, not filename.",
    access.includeOriginals
      ? "   original.url has the unchanged original, including GPS location."
      : "   Originals are not shared with this link.",
    access.canMarkProcessed
      ? "4. After finishing a photo, PUT its processedUrl (no body). If you cannot process a photo, PUT the same URL with the JSON body {\"outcome\":\"skipped\",\"reason\":\"...\"} instead, so people see why. Retries are safe. DELETE it to undo. To resume after a restart, GET the manifest with ?processed=false again (no after); stop once it lists no photo you have not already handled."
      : "4. This link cannot mark photos processed; keep track of finished ids yourself.",
    "",
    "Errors:",
    "- 410 link_expired: stop. Processed marks already set are kept. Ask the batch owner to extend the link, which keeps these URLs, or for a new link, then resume.",
    "- 410 link_revoked: stop. Marks are kept; only a new link from the owner can continue.",
    "- 410 photo_removed, or 404 for one photo (it was removed and then permanently deleted): skip that photo and continue.",
    "- 422 with retryable false: this photo's JPEG can never be made; skip it. 502 with retryable true: it may work on a later try; retry a few times, then skip it.",
    "",
    "Every URL contains this link's secret token. Do not write image URLs into shared documents.",
  ];
  return lines.join("\n") + "\n";
}
