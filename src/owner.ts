import { Hono } from "hono";
import { ensureDerivative } from "./derivative";
import { deletePrefix, objectSha256, originalKey, uploadTarget } from "./storage";
import { type AppEnv, MAX_UPLOAD_BYTES, isLocalHost, newId, newToken, normalizeContentType, nowIso, sha256Hex } from "./util";

type Vars = { owner: string };
export const owner = new Hono<{ Bindings: AppEnv; Variables: Vars }>();

type BatchRow = { id: string; title: string; notes: string; created_by: string; created_at: string; updated_at: string };
export type ImageRow = {
  id: string;
  batch_id: string;
  client_id: string;
  position: number;
  filename: string;
  content_type: string;
  bytes: number;
  sha256: string;
  status: "pending" | "uploaded";
  original_key: string;
  derivative_key: string | null;
  derivative_bytes: number | null;
  derivative_error: string | null;
  created_at: string;
  uploaded_at: string | null;
};
type GrantRow = {
  id: string;
  batch_id: string;
  label: string;
  include_originals: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};

const MAX_GRANT_HOURS = 24 * 30;
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

async function getBatch(env: AppEnv, id: string) {
  return env.DB.prepare("SELECT * FROM batches WHERE id = ?").bind(id).first<BatchRow>();
}
async function getImage(env: AppEnv, id: string) {
  return env.DB.prepare("SELECT * FROM images WHERE id = ?").bind(id).first<ImageRow>();
}
const touchBatch = (env: AppEnv, id: string) =>
  env.DB.prepare("UPDATE batches SET updated_at = ? WHERE id = ?").bind(nowIso(), id).run();

const publicImage = (row: ImageRow) => ({
  id: row.id,
  clientId: row.client_id,
  position: row.position,
  filename: row.filename,
  contentType: row.content_type,
  bytes: row.bytes,
  sha256: row.sha256,
  status: row.status,
  derivative: row.derivative_key ? "ready" : row.derivative_error ? "failed" : "pending",
  derivativeError: row.derivative_error,
  createdAt: row.created_at,
  uploadedAt: row.uploaded_at,
});

const publicGrant = (row: GrantRow) => ({
  id: row.id,
  label: row.label,
  includeOriginals: row.include_originals === 1,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  lastUsedAt: row.last_used_at,
  active: !row.revoked_at && row.expires_at > nowIso(),
});

owner.get("/me", (c) => c.json({ email: c.get("owner") }));

owner.get("/batches", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT b.*,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'uploaded') AS uploaded_count,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'pending') AS pending_count
     FROM batches b ORDER BY b.updated_at DESC`,
  ).all<BatchRow & { uploaded_count: number; pending_count: number }>();
  return c.json({
    batches: results.map((b) => ({
      id: b.id,
      title: b.title,
      notes: b.notes,
      createdAt: b.created_at,
      updatedAt: b.updated_at,
      uploadedCount: b.uploaded_count,
      pendingCount: b.pending_count,
    })),
  });
});

owner.post("/batches", async (c) => {
  const body = await c.req.json<{ title?: string; notes?: string }>().catch(() => ({}) as { title?: string; notes?: string });
  const now = nowIso();
  const batch: BatchRow = {
    id: newId("bat"),
    title: text(body.title, 200) || `Batch ${now.slice(0, 16).replace("T", " ")}`,
    notes: text(body.notes, 4000),
    created_by: c.get("owner"),
    created_at: now,
    updated_at: now,
  };
  await c.env.DB.prepare("INSERT INTO batches (id, title, notes, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(batch.id, batch.title, batch.notes, batch.created_by, batch.created_at, batch.updated_at)
    .run();
  return c.json({ batch: { id: batch.id, title: batch.title, notes: batch.notes, createdAt: now, updatedAt: now } }, 201);
});

owner.get("/batches/:id", async (c) => {
  const batch = await getBatch(c.env, c.req.param("id"));
  if (!batch) return c.json({ error: "not_found" }, 404);
  const [images, grants] = await Promise.all([
    c.env.DB.prepare("SELECT * FROM images WHERE batch_id = ? ORDER BY position").bind(batch.id).all<ImageRow>(),
    c.env.DB.prepare("SELECT * FROM grants WHERE batch_id = ? ORDER BY created_at DESC").bind(batch.id).all<GrantRow>(),
  ]);
  return c.json({
    batch: { id: batch.id, title: batch.title, notes: batch.notes, createdAt: batch.created_at, updatedAt: batch.updated_at },
    images: images.results.map(publicImage),
    grants: grants.results.map(publicGrant),
  });
});

owner.patch("/batches/:id", async (c) => {
  const batch = await getBatch(c.env, c.req.param("id"));
  if (!batch) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json<{ title?: string; notes?: string }>();
  const title = body.title === undefined ? batch.title : text(body.title, 200) || batch.title;
  const notes = body.notes === undefined ? batch.notes : text(body.notes, 4000);
  await c.env.DB.prepare("UPDATE batches SET title = ?, notes = ?, updated_at = ? WHERE id = ?").bind(title, notes, nowIso(), batch.id).run();
  return c.json({ batch: { id: batch.id, title, notes } });
});

owner.delete("/batches/:id", async (c) => {
  const batch = await getBatch(c.env, c.req.param("id"));
  if (!batch) return c.json({ error: "not_found" }, 404);
  // Remove the rows first so grants stop working immediately, then the objects.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM grants WHERE batch_id = ?").bind(batch.id),
    c.env.DB.prepare("DELETE FROM images WHERE batch_id = ?").bind(batch.id),
    c.env.DB.prepare("DELETE FROM batches WHERE id = ?").bind(batch.id),
  ]);
  await deletePrefix(c.env, `originals/${batch.id}/`);
  await deletePrefix(c.env, `derivatives/${batch.id}/`);
  return c.json({ deleted: batch.id });
});

/**
 * Registers one selected file and returns where to PUT it. Idempotent: the
 * browser generates `clientId` once per file and reuses it on every retry, and
 * a file whose SHA-256 is already in the batch maps to the existing image.
 */
owner.post("/batches/:id/uploads", async (c) => {
  const batch = await getBatch(c.env, c.req.param("id"));
  if (!batch) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json<{ clientId?: string; filename?: string; contentType?: string; bytes?: number; sha256?: string }>();
  const clientId = text(body.clientId, 100);
  const filename = text(body.filename, 255) || "photo";
  const sha256 = typeof body.sha256 === "string" ? body.sha256.toLowerCase() : "";
  const bytes = Number(body.bytes);
  const contentType = normalizeContentType(text(body.contentType, 100), filename);
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(clientId)) return c.json({ error: "invalid_client_id" }, 400);
  if (!/^[0-9a-f]{64}$/.test(sha256)) return c.json({ error: "invalid_sha256" }, 400);
  if (!Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_UPLOAD_BYTES) return c.json({ error: "invalid_size", maxBytes: MAX_UPLOAD_BYTES }, 400);
  if (!contentType) return c.json({ error: "unsupported_type" }, 415);

  const existing = async () =>
    c.env.DB.prepare("SELECT * FROM images WHERE batch_id = ? AND (client_id = ? OR sha256 = ?) ORDER BY client_id = ? DESC LIMIT 1")
      .bind(batch.id, clientId, sha256, clientId)
      .first<ImageRow>();

  let image = await existing();
  if (!image) {
    const id = newId("img");
    const now = nowIso();
    try {
      await c.env.DB.prepare(
        `INSERT INTO images (id, batch_id, client_id, position, filename, content_type, bytes, sha256, status, original_key, created_at)
         VALUES (?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM images WHERE batch_id = ?), ?, ?, ?, ?, 'pending', ?, ?)`,
      )
        .bind(id, batch.id, clientId, batch.id, filename, contentType, bytes, sha256, originalKey(batch.id, id), now)
        .run();
      await touchBatch(c.env, batch.id);
    } catch (err) {
      // A concurrent retry of the same file won the insert; use its row.
      if (!String(err).includes("UNIQUE")) throw err;
    }
    image = await existing();
    if (!image) return c.json({ error: "conflict" }, 409);
  }
  // Same bytes selected again under a new clientId: reuse the existing image.
  const duplicate = image.client_id !== clientId;

  if (image.status === "uploaded") return c.json({ image: publicImage(image), upload: null, duplicate });
  if (image.bytes !== bytes || image.content_type !== contentType || image.sha256 !== sha256) {
    return c.json({ error: "client_id_reused_for_different_file" }, 409);
  }
  const upload = await uploadTarget(c.env, new URL(c.req.url), image.original_key, image.id, image.content_type);
  return c.json({ image: publicImage(image), upload, duplicate });
});

/**
 * Marks an image uploaded only after its object exists in R2 with the declared
 * size and SHA-256. Until then it stays pending and invisible to agents.
 */
owner.post("/images/:id/complete", async (c) => {
  const image = await getImage(c.env, c.req.param("id"));
  if (!image) return c.json({ error: "not_found" }, 404);
  if (image.status === "uploaded") return c.json({ image: publicImage(image) });

  const head = await c.env.PHOTOS.head(image.original_key);
  if (!head) return c.json({ error: "object_missing" }, 409);
  if (head.size !== image.bytes || (await objectSha256(c.env, image.original_key)) !== image.sha256) {
    await c.env.PHOTOS.delete(image.original_key);
    return c.json({ error: "object_mismatch" }, 422);
  }
  await c.env.DB.prepare("UPDATE images SET status = 'uploaded', uploaded_at = ? WHERE id = ? AND status = 'pending'")
    .bind(nowIso(), image.id)
    .run();
  await touchBatch(c.env, image.batch_id);
  const updated = (await getImage(c.env, image.id))!;
  c.executionCtx.waitUntil(ensureDerivative(c.env, updated));
  return c.json({ image: publicImage(updated) });
});

owner.delete("/images/:id", async (c) => {
  const image = await getImage(c.env, c.req.param("id"));
  if (!image) return c.json({ error: "not_found" }, 404);
  await c.env.DB.prepare("DELETE FROM images WHERE id = ?").bind(image.id).run();
  await c.env.PHOTOS.delete([image.original_key, ...(image.derivative_key ? [image.derivative_key] : [])]);
  await touchBatch(c.env, image.batch_id);
  return c.json({ deleted: image.id });
});

owner.get("/images/:id/preview", async (c) => {
  const image = await getImage(c.env, c.req.param("id"));
  if (!image || image.status !== "uploaded") return c.json({ error: "not_found" }, 404);
  const result = await ensureDerivative(c.env, image);
  if ("error" in result) return c.json(result, 502);
  const object = await c.env.PHOTOS.get(result.key);
  if (!object) return c.json({ error: "not_found" }, 404);
  return new Response(object.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" } });
});

owner.get("/images/:id/original", async (c) => {
  const image = await getImage(c.env, c.req.param("id"));
  if (!image || image.status !== "uploaded") return c.json({ error: "not_found" }, 404);
  const object = await c.env.PHOTOS.get(image.original_key);
  if (!object) return c.json({ error: "not_found" }, 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": image.content_type,
      "Content-Disposition": `attachment; filename="${image.filename.replace(/[^\w.-]/g, "_")}"`,
      "Cache-Control": "private, no-store",
    },
  });
});

/** Local development without R2 S3 credentials: the browser PUTs through the Worker. */
owner.put("/dev-upload/:id", async (c) => {
  if (!c.env.DEV_OWNER_EMAIL || !isLocalHost(new URL(c.req.url)) || c.env.R2_ACCESS_KEY_ID) return c.json({ error: "not_found" }, 404);
  const image = await getImage(c.env, c.req.param("id"));
  if (!image || image.status !== "pending") return c.json({ error: "not_found" }, 404);
  if (c.req.header("content-type") !== image.content_type) return c.json({ error: "content_type_mismatch" }, 403);
  await c.env.PHOTOS.put(image.original_key, await c.req.arrayBuffer(), { httpMetadata: { contentType: image.content_type } });
  return c.body(null, 200);
});

owner.post("/batches/:id/grants", async (c) => {
  const batch = await getBatch(c.env, c.req.param("id"));
  if (!batch) return c.json({ error: "not_found" }, 404);
  const body = await c.req.json<{ label?: string; expiresInHours?: number; includeOriginals?: boolean }>();
  const hours = Number(body.expiresInHours ?? 72);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_GRANT_HOURS) return c.json({ error: "invalid_expiry", maxHours: MAX_GRANT_HOURS }, 400);
  const token = newToken();
  const grant: GrantRow = {
    id: newId("grt"),
    batch_id: batch.id,
    label: text(body.label, 200),
    include_originals: body.includeOriginals === true ? 1 : 0,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + hours * 3600_000).toISOString(),
    revoked_at: null,
    last_used_at: null,
  };
  await c.env.DB.prepare(
    "INSERT INTO grants (id, batch_id, token_hash, label, include_originals, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(grant.id, grant.batch_id, await sha256Hex(token), grant.label, grant.include_originals, c.get("owner"), grant.created_at, grant.expires_at)
    .run();
  const origin = new URL(c.req.url).origin;
  // The token is returned exactly once; only its hash is stored.
  return c.json({ grant: publicGrant(grant), token, manifestUrl: `${origin}/a/${token}/manifest.json` }, 201);
});

owner.delete("/grants/:id", async (c) => {
  const result = await c.env.DB.prepare("UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowIso(), c.req.param("id")).run();
  if (!result.meta.changes) return c.json({ error: "not_found" }, 404);
  return c.json({ revoked: c.req.param("id") });
});
