import { Hono } from "hono";
import { DERIVATIVE_MAX_EDGE, ensureDerivative } from "./derivative";
import { type ImageRow, setProcessed } from "./api";
import { type AppEnv, nowIso, sha256Hex } from "./util";

type Grant = { id: string; batch_id: string; include_originals: number; can_mark_processed: number; expires_at: string; revoked_at: string | null };
type Vars = { grant: Grant };

/**
 * Agent API. The bearer token in the path is the only credential: anyone
 * holding the link can read the batch until the grant expires or is revoked.
 * Links are read-only, except that a link created with "allow marking
 * processed" can also set and clear the processed mark on the batch's photos. Every request re-checks the grant in D1, so revocation and batch
 * deletion take effect immediately, and image bytes are streamed through the
 * Worker rather than handed out as long-lived R2 URLs.
 */
export const agent = new Hono<{ Bindings: AppEnv; Variables: Vars }>();

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};

agent.use("/:token/*", async (c, next) => {
  const token = c.req.param("token");
  const grant = /^pi_[A-Za-z0-9_-]{43}$/.test(token)
    ? await c.env.DB.prepare("SELECT id, batch_id, include_originals, can_mark_processed, expires_at, revoked_at FROM grants WHERE token_hash = ?")
        .bind(await sha256Hex(token))
        .first<Grant>()
    : null;
  if (!grant) return c.json({ error: "invalid_link", message: "This link does not exist, or its batch was deleted." }, 404, NO_STORE);
  // Marks this link set stay on the photos, so work can resume where it stopped.
  const kept = "Processed marks already set are kept.";
  if (grant.revoked_at) return c.json({ error: "link_revoked", message: `The batch owner revoked this link. ${kept} Ask the batch owner for a new link to continue.` }, 410, NO_STORE);
  if (grant.expires_at <= nowIso())
    return c.json(
      { error: "link_expired", expiredAt: grant.expires_at, message: `This link expired. ${kept} Ask the batch owner to extend it, which keeps these URLs, or for a new link.` },
      410,
      NO_STORE,
    );
  c.set("grant", grant);
  c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE grants SET last_used_at = ? WHERE id = ?").bind(nowIso(), grant.id).run());
  await next();
  for (const [k, v] of Object.entries(NO_STORE)) c.res.headers.set(k, v);
});

/**
 * Plain-text instructions for an agent handed this link: what the link allows
 * and how to work through the batch. Served at the link's root and returned
 * when the link is created, so the owner can paste it to an agent as is.
 */
export function agentInstructions(manifestUrl: string, access: { canMarkProcessed: boolean; includeOriginals: boolean; expiresAt: string }) {
  const lines = [
    "Photo Inbox agent link",
    "",
    `Manifest (JSON): ${manifestUrl}`,
    `This link expires at ${access.expiresAt}. It ${access.canMarkProcessed ? "can read the batch and mark photos processed" : "is read-only"}; it cannot upload, delete or move photos.`,
    "",
    "How to work through the batch:",
    "1. GET the manifest. batch.notes says what the owner wants done. images lists the photos in upload order; key on images[].id.",
    "2. Skip photos whose processed is not null: someone already handled them.",
    "3. For each remaining photo, GET image.url: a JPEG up to 2048px with location metadata removed.",
    access.includeOriginals
      ? "   original.url has the unchanged original, including GPS location."
      : "   Originals are not shared with this link.",
    access.canMarkProcessed
      ? "4. After finishing a photo, PUT its processedUrl (no body). Retries are safe. DELETE it to undo. Re-fetch the manifest to resume after a restart."
      : "4. This link cannot mark photos processed; keep track of finished ids yourself.",
    "",
    "Errors: 410 link_expired or link_revoked means stop and ask the owner for a new link; processed marks already set are kept. 404 for one photo means it was removed from the batch; skip it.",
    "Every URL contains this link's secret token. Do not write image URLs into shared documents.",
  ];
  return lines.join("\n") + "\n";
}

// The redirect reveals nothing; the instructions page checks the link.
agent.get("/:token", (c) => c.redirect(`${c.req.path}/`, 301));

agent.get("/:token/", (c) => {
  const grant = c.get("grant");
  const manifestUrl = `${new URL(c.req.url).origin}/a/${c.req.param("token")}/manifest.json`;
  const text = agentInstructions(manifestUrl, {
    canMarkProcessed: grant.can_mark_processed === 1,
    includeOriginals: grant.include_originals === 1,
    expiresAt: grant.expires_at,
  });
  return c.text(text, 200, { "Content-Type": "text/plain; charset=utf-8" });
});

agent.get("/:token/manifest.json", async (c) => {
  const grant = c.get("grant");
  const batch = await c.env.DB.prepare("SELECT id, title, notes, created_at, updated_at FROM batches WHERE id = ?")
    .bind(grant.batch_id)
    .first<{ id: string; title: string; notes: string; created_at: string; updated_at: string }>();
  if (!batch) return c.json({ error: "invalid_link" }, 404);
  const { results } = await c.env.DB.prepare("SELECT * FROM images WHERE batch_id = ? AND status = 'uploaded' AND deleted_at IS NULL ORDER BY position")
    .bind(batch.id)
    .all<ImageRow>();
  const base = `${new URL(c.req.url).origin}/a/${c.req.param("token")}`;
  const head = {
    generatedAt: nowIso(),
    batch: { id: batch.id, title: batch.title, notes: batch.notes, createdAt: batch.created_at, updatedAt: batch.updated_at },
    access: {
      readOnly: grant.can_mark_processed !== 1,
      canMarkProcessed: grant.can_mark_processed === 1,
      expiresAt: grant.expires_at,
      originalsIncluded: grant.include_originals === 1,
    },
    imageCount: results.length,
  };
  if (c.req.query("compact") === "1") {
    // Small enough to read into a model's context: the per-photo URLs and
    // constant fields are stated once as templates instead of on every photo.
    return c.json({
      schema: "photo-inbox.manifest.compact.v1",
      ...head,
      urls: {
        image: `${base}/images/{id}.jpg`,
        original: grant.include_originals === 1 ? `${base}/images/{id}/original` : null,
        processed: grant.can_mark_processed === 1 ? `${base}/images/{id}/processed` : null,
      },
      image: { contentType: "image/jpeg", maxEdge: DERIVATIVE_MAX_EDGE, locationMetadata: "removed" },
      images: results.map((img) => ({
        id: img.id,
        position: img.position,
        filename: img.filename,
        processed: img.processed_at ? { at: img.processed_at, by: img.processed_by } : null,
      })),
      notes: [
        "Images are listed in upload order. Replace {id} in a urls template with an image id to get its URL; a null template means this link does not allow it.",
        "urls.image is a JPEG with EXIF, XMP and IPTC metadata removed, rotated upright and scaled to fit 2048px. Drop ?compact=1 for per-photo details such as sizes and checksums.",
        "URLs embed this link's token; they stop working when the link expires or is revoked (410 link_expired or link_revoked). Processed marks are kept. The owner can extend an expired link, which keeps these URLs, or create a new one; either way, resume where this one stopped.",
        "A photo removed from the batch after this manifest was fetched returns 410 photo_removed: skip it. An image error with retryable false (status 422) will not succeed on retry.",
        "processed is shared state: people on the batch and other agent links can set or clear it. When access.canMarkProcessed is true, PUT the processed URL after finishing a photo (retries are safe) and DELETE it to undo.",
      ],
    });
  }
  return c.json({
    schema: "photo-inbox.manifest.v1",
    ...head,
    images: results.map((img, index) => ({
      id: img.id,
      index,
      position: img.position,
      filename: img.filename,
      uploadedAt: img.uploaded_at,
      // null until someone (a person or an agent link) marks the photo processed.
      processed: img.processed_at ? { at: img.processed_at, by: img.processed_by } : null,
      // PUT to mark processed, DELETE to clear. Present only when this link may do so.
      processedUrl: grant.can_mark_processed === 1 ? `${base}/images/${img.id}/processed` : null,
      original: {
        contentType: img.content_type,
        bytes: img.bytes,
        sha256: img.sha256,
        // Originals keep all camera metadata, including GPS location.
        url: grant.include_originals === 1 ? `${base}/images/${img.id}/original` : null,
      },
      image: {
        contentType: "image/jpeg",
        maxEdge: DERIVATIVE_MAX_EDGE,
        locationMetadata: "removed",
        status: img.derivative_key ? "ready" : img.derivative_error ? "failed" : "generated_on_first_request",
        error: img.derivative_error,
        // Known once the JPEG exists; sha256 is null for JPEGs made before checksums were recorded.
        bytes: img.derivative_key ? img.derivative_bytes : null,
        sha256: img.derivative_key ? img.derivative_sha256 : null,
        url: `${base}/images/${img.id}.jpg`,
      },
    })),
    notes: [
      "Images are listed in upload order (index 0 first). Image ids are stable for the life of the batch.",
      "image.url is a JPEG with EXIF, XMP and IPTC metadata removed, rotated upright and scaled to fit 2048px.",
      "URLs embed this link's token; they stop working when the link expires or is revoked (410 link_expired or link_revoked). Processed marks are kept. The owner can extend an expired link, which keeps these URLs, or create a new one; either way, resume where this one stopped.",
      "A photo removed from the batch after this manifest was fetched returns 410 photo_removed: skip it. An image error with retryable false (status 422) will not succeed on retry.",
      "processed is shared state: people on the batch and other agent links can set or clear it. When access.canMarkProcessed is true, PUT processedUrl after finishing a photo (retries are safe) and DELETE it to undo.",
    ],
  });
});

agent.get("/:token/images/:file{img_[0-9a-f]{32}\\.jpg}", async (c) => {
  const id = c.req.param("file").slice(0, -4);
  const image = await batchImage(c.env, c.get("grant"), id);
  if (!image) return missing(c.env, c.get("grant"), id);
  const result = await ensureDerivative(c.env, image);
  if ("error" in result) {
    // Only a conversion error might pass on a later try; a missing or oversized original never will.
    const retryable = result.error === "conversion_failed";
    return c.json({ ...result, retryable }, retryable ? 502 : 422);
  }
  const object = await c.env.PHOTOS.get(result.key);
  if (!object) return c.json({ error: "not_found" }, 404);
  return new Response(object.body, {
    headers: { "Content-Type": "image/jpeg", "Content-Length": String(object.size), "Content-Disposition": inlineName(image.filename.replace(/\.[^.]*$/, "") + ".jpg") },
  });
});

agent.get("/:token/images/:id/original", async (c) => {
  const grant = c.get("grant");
  if (grant.include_originals !== 1) return c.json({ error: "originals_not_shared" }, 403);
  const image = await batchImage(c.env, grant, c.req.param("id"));
  if (!image) return missing(c.env, grant, c.req.param("id"));
  const object = await c.env.PHOTOS.get(image.original_key);
  if (!object) return c.json({ error: "not_found" }, 404);
  return new Response(object.body, {
    headers: { "Content-Type": image.content_type, "Content-Length": String(object.size), "Content-Disposition": inlineName(image.filename) },
  });
});

agent.on(["PUT", "DELETE"], "/:token/images/:id/processed", async (c) => {
  const grant = c.get("grant");
  if (grant.can_mark_processed !== 1) return c.json({ error: "read_only_link" }, 403);
  const image = await setProcessed(c.env, grant.batch_id, c.req.param("id"), c.req.method === "PUT" ? `agent:${grant.id}` : null);
  if (!image) return missing(c.env, grant, c.req.param("id"));
  return c.json({ id: image.id, processed: image.processed_at ? { at: image.processed_at, by: image.processed_by } : null });
});

agent.all("*", (c) => c.json({ error: "not_found" }, 404, NO_STORE));

/** Suggests the photo's own filename to clients that save the download. */
const inlineName = (filename: string) => `inline; filename="${filename.replace(/[^\w.-]/g, "_")}"`;

/**
 * 410 for a photo someone moved to the trash, so an agent can skip it rather
 * than treat it as an error; 404 for anything else.
 */
async function missing(env: AppEnv, grant: Grant, imageId: string) {
  const trashed = await env.DB.prepare("SELECT 1 FROM images WHERE id = ? AND batch_id = ? AND deleted_at IS NOT NULL").bind(imageId, grant.batch_id).first();
  return trashed
    ? Response.json({ error: "photo_removed", message: "Someone on the batch moved this photo to the trash. Skip it." }, { status: 410 })
    : Response.json({ error: "not_found" }, { status: 404 });
}

function batchImage(env: AppEnv, grant: Grant, imageId: string) {
  return env.DB.prepare("SELECT * FROM images WHERE id = ? AND batch_id = ? AND status = 'uploaded' AND deleted_at IS NULL").bind(imageId, grant.batch_id).first<ImageRow>();
}
