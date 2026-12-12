import { Hono } from "hono";
import { agentInstructions } from "./instructions";
import { DERIVATIVE_MAX_EDGE, ensureDerivative } from "./derivative";
import { type ImageRow, markRequest, publicMark, setProcessed } from "./api";
import { type AppEnv, downloadDisposition, nowIso, sha256Hex } from "./util";

type Grant = { id: string; batch_id: string; label: string; include_originals: number; can_mark_processed: number; expires_at: string; revoked_at: string | null };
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

/** Most images one manifest response lists when the agent asks for a page. */
const MAX_PAGE = 500;

/**
 * Positions are not a resume point: an upload that completes late, or a photo
 * restored from the trash, can sit behind a cursor, and positions can be reused.
 */
const PAGING_NOTE =
  "For a large batch, fetch ?processed=false&limit=50 and follow next until it is null; after is only valid within that pass. " +
  "To resume later, or when next is null but counts.unprocessed is above 0 (a photo arrived or was unmarked behind the cursor), fetch ?processed=false again without after, " +
  "and stop once a pass lists no photo you have not already handled: a read-only link, or photos you leave unmarked, keep counts.unprocessed above 0. counts covers the whole batch.";

const SKIP_NOTE =
  "If a photo cannot be processed, PUT its processed URL with the JSON body {\"outcome\":\"skipped\",\"reason\":\"...\"} instead, so people see why. processed.outcome is \"done\" or \"skipped\"; a skipped photo is handled (it counts as processed, and in counts.skipped, and is left out of processed=false), but the batch's trash is only emptied once every photo is done. An existing mark is kept whole, so check processed.outcome in the response: to change a mark, DELETE it first.";

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};

agent.use("/:token/*", async (c, next) => {
  const token = c.req.param("token");
  const grant = /^pi_[A-Za-z0-9_-]{43}$/.test(token)
    ? await c.env.DB.prepare("SELECT id, batch_id, label, include_originals, can_mark_processed, expires_at, revoked_at FROM grants WHERE token_hash = ?")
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

// Runs after the link check above, so an unknown link still gets 404 and an expired one 410.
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
  // Optional filters so an agent working through a large batch can fetch only
  // what it still needs, a page at a time: ?processed=false&limit=50&after=<position>.
  const processed = c.req.query("processed");
  const limit = c.req.query("limit");
  const after = c.req.query("after");
  if (processed !== undefined && processed !== "true" && processed !== "false") return c.json({ error: "invalid_processed", allowed: ["true", "false"] }, 400);
  if (limit !== undefined && !(/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= MAX_PAGE)) return c.json({ error: "invalid_limit", max: MAX_PAGE }, 400);
  if (after !== undefined && !/^\d+$/.test(after)) return c.json({ error: "invalid_after" }, 400);
  // index is the photo's place among all live photos, whatever the filters.
  // One batch is one transaction, so counts always agree with the page even while photos are marked, trashed or uploaded.
  const [{ results: rows }, countsResult] = await c.env.DB.batch<unknown>([
    c.env.DB.prepare(
      `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (ORDER BY position) - 1 AS idx FROM images WHERE batch_id = ?1 AND status = 'uploaded' AND deleted_at IS NULL)
       WHERE position > ?2 AND (?3 IS NULL OR (processed_at IS NOT NULL) = ?3) ORDER BY position LIMIT ?4`,
    ).bind(batch.id, Number(after ?? 0), processed === undefined ? null : processed === "true" ? 1 : 0, limit === undefined ? -1 : Number(limit) + 1),
    c.env.DB.prepare(
      "SELECT COUNT(*) AS total, COUNT(processed_at) AS processed, COUNT(processed_skip_reason) AS skipped FROM images WHERE batch_id = ? AND status = 'uploaded' AND deleted_at IS NULL",
    ).bind(batch.id),
  ]);
  const more = limit !== undefined && rows.length > Number(limit);
  const results = (more ? rows.slice(0, -1) : rows) as (ImageRow & { idx: number })[];
  const counts = countsResult.results[0] as { total: number; processed: number; skipped: number };
  const base = `${new URL(c.req.url).origin}/a/${c.req.param("token")}`;
  let next: string | null = null;
  if (more) {
    const url = new URL(c.req.url);
    url.searchParams.set("after", String(results.at(-1)!.position));
    next = url.toString();
  }
  const head = {
    generatedAt: nowIso(),
    batch: { id: batch.id, title: batch.title, notes: batch.notes, createdAt: batch.created_at, updatedAt: batch.updated_at },
    access: {
      readOnly: grant.can_mark_processed !== 1,
      canMarkProcessed: grant.can_mark_processed === 1,
      expiresAt: grant.expires_at,
      originalsIncluded: grant.include_originals === 1,
      // This link's own marks carry this value in processed.by, so the agent can tell them from others'.
      markedBy: `agent:${grant.id}`,
      label: grant.label,
    },
    // Whole batch, whatever the filters. processed includes skipped photos; skipped is that part of it.
    counts: { total: counts.total, processed: counts.processed, skipped: counts.skipped, unprocessed: counts.total - counts.processed },
    // Images in this response.
    imageCount: results.length,
    // The next page with the same filters, or null when this is the last.
    next,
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
        note: img.note,
        processed: publicMark(img),
      })),
      notes: [
        "Images are listed in upload order. Replace {id} in a urls template with an image id to get its URL; a null template means this link does not allow it.",
        PAGING_NOTE,
        "urls.image is a JPEG with EXIF, XMP and IPTC metadata removed, rotated upright and scaled to fit 2048px. Drop ?compact=1 for per-photo details such as sizes and checksums.",
        "URLs embed this link's token; they stop working when the link expires or is revoked (410 link_expired or link_revoked). Processed marks are kept. The owner can extend an expired link, which keeps these URLs, or create a new one; either way, resume where this one stopped.",
        "A photo removed from the batch after this manifest was fetched returns 410 photo_removed, or 404 once it is permanently deleted: skip it. An image error with retryable false (status 422) will not succeed on retry; one with retryable true (502) may succeed on a later try, so retry a few times, then skip it.",
        "processed is shared state: people on the batch and other agent links can set or clear it. When access.canMarkProcessed is true, PUT the processed URL after finishing a photo (retries are safe) and DELETE it to undo. Marks this link sets have processed.by equal to access.markedBy.",
        SKIP_NOTE,
      ],
    });
  }
  return c.json({
    schema: "photo-inbox.manifest.v1",
    ...head,
    images: results.map((img) => ({
      id: img.id,
      index: img.idx,
      position: img.position,
      filename: img.filename,
      uploadedAt: img.uploaded_at,
      // Context from the people on the batch for this one photo; "" when none.
      note: img.note,
      // null until someone (a person or an agent link) marks the photo processed.
      processed: publicMark(img),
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
        // Known once the JPEG exists; sha256 is null for a JPEG made before checksums were recorded until it is next served.
        bytes: img.derivative_key ? img.derivative_bytes : null,
        sha256: img.derivative_key ? img.derivative_sha256 : null,
        url: `${base}/images/${img.id}.jpg`,
      },
    })),
    notes: [
      "Images are listed in upload order (index 0 first). Image ids are stable for the life of the batch; index and position are not identifiers, and index shifts when photos are removed.",
      PAGING_NOTE,
      "image.url is a JPEG with EXIF, XMP and IPTC metadata removed, rotated upright and scaled to fit 2048px.",
      "URLs embed this link's token; they stop working when the link expires or is revoked (410 link_expired or link_revoked). Processed marks are kept. The owner can extend an expired link, which keeps these URLs, or create a new one; either way, resume where this one stopped.",
      "A photo removed from the batch after this manifest was fetched returns 410 photo_removed, or 404 once it is permanently deleted: skip it. An image error with retryable false (status 422) will not succeed on retry; one with retryable true (502) may succeed on a later try, so retry a few times, then skip it.",
      "processed is shared state: people on the batch and other agent links can set or clear it. When access.canMarkProcessed is true, PUT processedUrl after finishing a photo (retries are safe) and DELETE it to undo. Marks this link sets have processed.by equal to access.markedBy.",
      SKIP_NOTE,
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
    headers: { "Content-Type": "image/jpeg", "Content-Length": String(object.size), "Content-Disposition": downloadDisposition("inline", image.filename, image.id, ".jpg") },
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
    headers: { "Content-Type": image.content_type, "Content-Length": String(object.size), "Content-Disposition": downloadDisposition("inline", image.filename, image.id) },
  });
});

agent.on(["PUT", "DELETE"], "/:token/images/:id/processed", async (c) => {
  const grant = c.get("grant");
  if (grant.can_mark_processed !== 1) return c.json({ error: "read_only_link" }, 403);
  const mark = c.req.method === "PUT" ? await markRequest(c.req.raw) : { skipReason: null };
  if ("error" in mark) return c.json(mark, 400);
  const image = await setProcessed(c.env, grant.batch_id, c.req.param("id"), c.req.method === "PUT" ? `agent:${grant.id}` : null, mark.skipReason);
  if (!image) return missing(c.env, grant, c.req.param("id"));
  return c.json({ id: image.id, processed: publicMark(image) });
});

agent.all("*", (c) => c.json({ error: "not_found" }, 404, NO_STORE));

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
