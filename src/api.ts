import { Hono, type Context } from "hono";
import { agentInstructions } from "./instructions";
import { ensureDerivative, IMAGES_INPUT_LIMIT, thumbnail } from "./derivative";
import { deletePrefix, objectSha256, originalKey, thumbnailKey, uploadTarget } from "./storage";
import { type AppEnv, MAX_UPLOAD_BYTES, downloadDisposition, isLocalHost, newId, newToken, nowIso, sha256Hex } from "./util";
import { normalizeContentType } from "../public/formats.js";

/**
 * Signed-in user API. Signing in through Cloudflare Access only identifies the
 * user (`c.get("user")`, a lowercased email). Every batch, image, member and
 * link operation is authorized here against D1:
 *
 * - owner:  the user who created the batch. Full control.
 * - editor: a person the owner explicitly shared the batch with. Can list the
 *           batch, view previews, download originals (with GPS), rename it
 *           and edit its notes and photo notes, upload, retry, delete and restore photos, set the
 *           processed mark. Cannot delete the batch, share it, see members,
 *           or manage agent links.
 * - viewer: can read notes, photo notes, live previews and processed marks, not originals or trash.
 * - anyone else: the batch does not exist for them (404).
 */
type Vars = { user: string };
type Ctx = Context<{ Bindings: AppEnv; Variables: Vars }>;
export const api = new Hono<{ Bindings: AppEnv; Variables: Vars }>();

type Role = "owner" | "editor" | "viewer";
type BatchRow = {
  id: string;
  owner_email: string;
  title: string;
  notes: string;
  created_at: string;
  updated_at: string;
  /** When the owner's retention setting permanently deletes it, or null for never. */
  deletes_at?: string | null;
  /** When it is cleared for being empty, or null while it has photos outside the trash. */
  clears_at?: string | null;
};

const MAX_RETENTION_DAYS = 3650;
/** A trashed photo is permanently deleted this long after it was trashed, even if the batch is not done. */
export const TRASH_DAYS = 14;
const DAY_MS = 24 * 3600_000;
const plusDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY_MS).toISOString();
/**
 * SQL for a batch's deletion time from its owner's retention setting: its last
 * activity (updated_at, see touchBatch) plus retention_days, in the same ISO
 * format as created_at, or NULL.
 * Expects batches aliased b and user_settings aliased s.
 */
const DELETES_AT = `CASE WHEN s.retention_days IS NULL THEN NULL
  ELSE strftime('%Y-%m-%dT%H:%M:%fZ', b.updated_at, '+' || s.retention_days || ' days') END`;
/** An empty batch is cleared this long after it became empty: its last photo moved to Trash, or its creation if it never had one. */
export const EMPTY_BATCH_DAYS = 14;
/**
 * SQL for when an empty batch is cleared, or NULL while it has a photo outside
 * the trash (an incomplete upload counts). Every remaining row is then in the
 * trash, so it counts from the latest move to Trash, which gives a batch the
 * full 14 days after its last photo goes, or from creation when no row is left
 * (it never had a photo, or its only one was an incomplete upload, which is
 * discarded instead of trashed). Photos only leave the trash for good when the
 * batch is processed (so it still has live photos) or TRASH_DAYS after they
 * were trashed, no later than the batch is cleared, so a purge never brings
 * the date forward. Expects batches aliased b.
 */
const CLEARS_AT = `CASE WHEN EXISTS (SELECT 1 FROM images i WHERE i.batch_id = b.id AND i.deleted_at IS NULL) THEN NULL
  ELSE strftime('%Y-%m-%dT%H:%M:%fZ',
    COALESCE((SELECT MAX(i.deleted_at) FROM images i WHERE i.batch_id = b.id), b.created_at), '+${EMPTY_BATCH_DAYS} days') END`;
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
  derivative_sha256: string | null;
  derivative_width: number | null;
  derivative_height: number | null;
  derivative_error: string | null;
  created_at: string;
  uploaded_at: string | null;
  processed_at: string | null;
  processed_by: string | null;
  processed_skip_reason: string | null;
  /** Optional context for whoever processes the photo; '' when none. */
  note: string;
  deleted_at: string | null;
  deleted_by: string | null;
};
type GrantRow = {
  id: string;
  batch_id: string;
  label: string;
  include_originals: number;
  can_mark_processed: number;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};
type MemberRow = { email: string; role: Exclude<Role, "owner">; added_at: string };

const MAX_GRANT_HOURS = 24 * 30;
/** A link lifetime in hours: a JSON number above 0 and at most MAX_GRANT_HOURS. Strings, booleans and arrays are rejected, not coerced. */
const validHours = (value: unknown): value is number => typeof value === "number" && value > 0 && value <= MAX_GRANT_HOURS;
const invalidExpiry = (c: Ctx) => c.json({ error: "invalid_expiry", maxHours: MAX_GRANT_HOURS }, 400);
/** The parsed JSON body when it is an object, or null for none, malformed JSON, null, arrays and other values. */
async function jsonObject(c: Ctx): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const notFound = (c: Ctx) => c.json({ error: "not_found" }, 404);
const ownerOnly = (c: Ctx) => c.json({ error: "owner_only" }, 403);
const readOnly = (c: Ctx) => c.json({ error: "read_only" }, 403);

/** The batch and the user's role on it, or null when the user may not see it. */
async function batchAccess(env: AppEnv, batchId: string, user: string) {
  const row = await env.DB.prepare(
    `SELECT b.*, CASE WHEN b.owner_email = ?1 THEN 'owner' ELSE m.role END AS role, ${DELETES_AT} AS deletes_at, ${CLEARS_AT} AS clears_at
     FROM batches b LEFT JOIN batch_members m ON m.batch_id = b.id AND m.email = ?1
     LEFT JOIN user_settings s ON s.email = b.owner_email
     WHERE b.id = ?2 AND (b.owner_email = ?1 OR m.email IS NOT NULL)`,
  )
    .bind(user, batchId)
    .first<BatchRow & { role: Role }>();
  return row ? { batch: row as BatchRow, role: row.role } : null;
}

/** The image and the user's role on its batch, or null when the user may not see it. */
async function imageAccess(env: AppEnv, imageId: string, user: string) {
  const image = await env.DB.prepare("SELECT * FROM images WHERE id = ?").bind(imageId).first<ImageRow>();
  if (!image) return null;
  const access = await batchAccess(env, image.batch_id, user);
  if (!access || (access.role === "viewer" && (image.deleted_at || image.status !== "uploaded"))) return null;
  return { image, role: access.role };
}

/**
 * Sets (by = who) or clears (by = null) the processed mark on a live uploaded
 * photo in the batch. Setting is idempotent: a retry keeps the first time and
 * marker. A done mark may complete the batch, which empties its trash; a skip never does.
 * Returns the updated row, or null when the photo is not live in the batch.
 */
export async function setProcessed(env: AppEnv, batchId: string, imageId: string, by: string | null, skipReason: string | null = null) {
  const live = "id = ? AND batch_id = ? AND status = 'uploaded' AND deleted_at IS NULL";
  // An existing mark is kept whole: a retry, or a skip after a done mark, changes nothing.
  const update =
    by === null
      ? env.DB.prepare(`UPDATE images SET processed_at = NULL, processed_by = NULL, processed_skip_reason = NULL WHERE ${live}`).bind(imageId, batchId)
      : env.DB.prepare(
          `UPDATE images SET processed_at = COALESCE(processed_at, ?), processed_by = COALESCE(processed_by, ?),
             processed_skip_reason = CASE WHEN processed_at IS NULL THEN ? ELSE processed_skip_reason END WHERE ${live}`,
        ).bind(nowIso(), by, skipReason, imageId, batchId);
  if (!(await update.run()).meta.changes) return null;
  await touchBatch(env, batchId);
  if (by !== null) await purgeTrashIfProcessed(env, batchId);
  return env.DB.prepare("SELECT * FROM images WHERE id = ?").bind(imageId).first<ImageRow>();
}

/** The processed mark as the API and manifest show it, or null. */
export const publicMark = (row: ImageRow) =>
  row.processed_at
    ? { at: row.processed_at, by: row.processed_by, outcome: row.processed_skip_reason === null ? "done" : "skipped", reason: row.processed_skip_reason }
    : null;

/**
 * Reads an optional PUT body for the processed mark: none or {"outcome":"done"}
 * marks it done; {"outcome":"skipped","reason":"..."} records a skip, reason required.
 */
export async function markRequest(req: Request): Promise<{ skipReason: string | null } | { error: string }> {
  // A reason is at most 500 characters, so a larger body is never valid; stop reading there.
  if (Number(req.headers.get("content-length") ?? 0) > MAX_MARK_BODY) return { error: "body_too_large" };
  const raw = await req.text();
  if (raw.length > MAX_MARK_BODY) return { error: "body_too_large" };
  if (!raw.trim()) return { skipReason: null };
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { error: "invalid_json" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { error: "invalid_json" };
  const { outcome, reason } = body as { outcome?: unknown; reason?: unknown };
  if (outcome === undefined || outcome === "done") return { skipReason: null };
  if (outcome !== "skipped") return { error: "invalid_outcome" };
  // Cut by code point so an emoji at the limit is kept whole or dropped, never split.
  const text = typeof reason === "string" ? [...reason.trim()].slice(0, 500).join("").trim() : "";
  return text ? { skipReason: text } : { error: "reason_required" };
}
const MAX_MARK_BODY = 16 * 1024;

/** An upload still incomplete this long after it was registered counts as failed. */
export const STALE_UPLOAD_HOURS = 24;
const staleBefore = (now: string) => new Date(Date.parse(now) - STALE_UPLOAD_HOURS * 3600_000).toISOString();

/**
 * Permanently deletes a batch's trashed photos, rows and stored files, once at
 * least one live uploaded photo remains and every live uploaded photo is marked
 * done. A skipped photo keeps the trash like an unmarked one, so an agent that
 * skips photos it could not handle never empties the trash. An incomplete
 * upload keeps the trash until it is STALE_UPLOAD_HOURS old; then it counts as
 * failed and is ignored, like a discarded one. A batch with no live uploaded
 * photo keeps the trash. With batchId null, checks every
 * batch (the hourly job, which catches uploads that became stale). The check
 * and the delete are one statement, so a concurrent unmark or upload either
 * lands first and keeps the trash, or lands after the purge.
 */
export async function purgeTrashIfProcessed(env: AppEnv, batchId: string | null, now = nowIso()) {
  const { results } = await env.DB.prepare(
    `DELETE FROM images WHERE deleted_at IS NOT NULL AND (?1 IS NULL OR batch_id = ?1)
       AND EXISTS (SELECT 1 FROM images i WHERE i.batch_id = images.batch_id AND i.deleted_at IS NULL AND i.status = 'uploaded')
       AND NOT EXISTS (SELECT 1 FROM images i WHERE i.batch_id = images.batch_id AND i.deleted_at IS NULL
         AND ((i.status = 'uploaded' AND (i.processed_at IS NULL OR i.processed_skip_reason IS NOT NULL)) OR (i.status = 'pending' AND i.created_at > ?2)))
     RETURNING id, batch_id, original_key, derivative_key`,
  )
    .bind(batchId, staleBefore(now))
    .all<StoredFiles>();
  await deleteObjects(env, results);
  return results.length;
}

type StoredFiles = { id: string; batch_id: string; original_key: string; derivative_key: string | null };

/** Deletes each photo's stored files: the original, the shared JPEG, and the thumbnail if one was ever made. */
async function deleteObjects(env: AppEnv, rows: StoredFiles[]) {
  const keys = rows.flatMap((r) => [r.original_key, thumbnailKey(r.batch_id, r.id), ...(r.derivative_key ? [r.derivative_key] : [])]);
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) await env.PHOTOS.delete(keys.slice(i, i + 1000));
}

/**
 * Permanently deletes photos, rows and stored files, that have been in the
 * trash for TRASH_DAYS, whether or not their batch is processed. Runs from the
 * hourly cron trigger, so a photo can outlive its expiry by up to an hour.
 */
export async function purgeExpiredTrash(env: AppEnv, now = nowIso()) {
  const { results } = await env.DB.prepare(
    `DELETE FROM images WHERE id IN (SELECT id FROM images WHERE deleted_at IS NOT NULL AND deleted_at <= ? LIMIT 400)
     RETURNING id, batch_id, original_key, derivative_key`,
  )
    .bind(plusDays(now, -TRASH_DAYS))
    .all<StoredFiles>();
  await deleteObjects(env, results);
  return results.map((r) => r.id);
}

/**
 * Records activity on the batch: an upload, a delete or restore, a title or
 * notes edit (which sets updated_at itself), a photo note edit, or a processed mark, by the owner,
 * a shared person or an agent link. Retention counts from it. Viewing, sharing
 * and agent link changes do not count.
 */
const touchBatch = (env: AppEnv, id: string) =>
  env.DB.prepare("UPDATE batches SET updated_at = ? WHERE id = ?").bind(nowIso(), id).run();

const publicBatch = (b: BatchRow, role: Role) => ({
  id: b.id,
  title: b.title,
  notes: b.notes,
  ownerEmail: b.owner_email,
  role,
  createdAt: b.created_at,
  updatedAt: b.updated_at,
  deletesAt: b.deletes_at ?? null,
  clearsAt: b.clears_at ?? null,
});

/** Permanently deletes a batch with its photos, stored files, shares and agent links. */
export async function deleteBatch(env: AppEnv, id: string) {
  // Remove the rows first so links and shares stop working immediately, then the objects.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM grants WHERE batch_id = ?").bind(id),
    env.DB.prepare("DELETE FROM batch_members WHERE batch_id = ?").bind(id),
    env.DB.prepare("DELETE FROM images WHERE batch_id = ?").bind(id),
    env.DB.prepare("DELETE FROM batches WHERE id = ?").bind(id),
  ]);
  await deletePrefix(env, `originals/${id}/`);
  await deletePrefix(env, `derivatives/${id}/`);
  await deletePrefix(env, `thumbnails/${id}/`);
}

/**
 * Deletes batches whose owner's retention period has passed. Runs from the
 * hourly cron trigger, so a batch can outlive its deletion time by up to an hour.
 */
export async function deleteExpiredBatches(env: AppEnv, now = nowIso()) {
  const { results } = await env.DB.prepare(
    `SELECT b.id FROM batches b JOIN user_settings s ON s.email = b.owner_email
     WHERE s.retention_days IS NOT NULL AND ${DELETES_AT} <= ? LIMIT 100`,
  )
    .bind(now)
    .all<{ id: string }>();
  for (const { id } of results) await deleteBatch(env, id);
  return results.map((r) => r.id);
}

/**
 * Deletes batches that have had no photos outside the trash for
 * EMPTY_BATCH_DAYS since they became empty (or were created), the same way
 * retention does. Runs from the hourly cron trigger.
 */
export async function clearEmptyBatches(env: AppEnv, now = nowIso()) {
  const { results } = await env.DB.prepare(`SELECT b.id FROM batches b WHERE ${CLEARS_AT} <= ? LIMIT 100`)
    .bind(now)
    .all<{ id: string }>();
  for (const { id } of results) await deleteBatch(env, id);
  return results.map((r) => r.id);
}

const publicImage = (row: ImageRow) => ({
  id: row.id,
  clientId: row.client_id,
  position: row.position,
  filename: row.filename,
  contentType: row.content_type,
  bytes: row.bytes,
  sha256: row.sha256,
  status: row.status,
  /** An incomplete upload older than STALE_UPLOAD_HOURS: shown as failed until it is selected again or discarded. */
  uploadFailed: row.status === "pending" && row.created_at <= staleBefore(nowIso()),
  derivative: row.derivative_key ? "ready" : row.derivative_error ? "failed" : "pending",
  derivativeError: row.derivative_error,
  /** The preview JPEG's pixel size, so the photo screen can hold its space while it loads. Null until known. */
  previewSize: row.derivative_width && row.derivative_height ? { width: row.derivative_width, height: row.derivative_height } : null,
  createdAt: row.created_at,
  uploadedAt: row.uploaded_at,
  processed: publicMark(row),
  note: row.note,
  trashed: row.deleted_at ? { at: row.deleted_at, by: row.deleted_by, expiresAt: plusDays(row.deleted_at, TRASH_DAYS) } : null,
});

const publicGrant = (row: GrantRow) => ({
  id: row.id,
  label: row.label,
  includeOriginals: row.include_originals === 1,
  canMarkProcessed: row.can_mark_processed === 1,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  lastUsedAt: row.last_used_at,
  active: !row.revoked_at && row.expires_at > nowIso(),
});

api.get("/me", (c) => c.json({ email: c.get("user") }));

// ---------- Settings (each user's own) ----------

api.get("/settings", async (c) => {
  const row = await c.env.DB.prepare("SELECT retention_days FROM user_settings WHERE email = ?").bind(c.get("user")).first<{ retention_days: number | null }>();
  return c.json({ retentionDays: row?.retention_days ?? null });
});

/** retentionDays: whole days from 1 to 3650, or null for never. Applies to all of the user's batches, existing and new. */
api.put("/settings", async (c) => {
  const body = await c.req.json<{ retentionDays?: unknown }>().catch(() => ({}) as { retentionDays?: unknown });
  const days = body.retentionDays;
  if (days !== null && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= MAX_RETENTION_DAYS)) {
    return c.json({ error: "invalid_retention", maxDays: MAX_RETENTION_DAYS }, 400);
  }
  await c.env.DB.prepare(
    "INSERT INTO user_settings (email, retention_days, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO UPDATE SET retention_days = ?2, updated_at = ?3",
  )
    .bind(c.get("user"), days, nowIso())
    .run();
  return c.json({ retentionDays: days });
});

// ---------- Batches ----------

api.get("/batches", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT b.*, CASE WHEN b.owner_email = ?1 THEN 'owner' ELSE m.role END AS role, ${DELETES_AT} AS deletes_at, ${CLEARS_AT} AS clears_at,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'uploaded' AND i.deleted_at IS NULL) AS uploaded_count,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'uploaded' AND i.deleted_at IS NULL AND i.processed_at IS NOT NULL) AS processed_count,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'uploaded' AND i.deleted_at IS NULL AND i.processed_skip_reason IS NOT NULL) AS skipped_count,
       (SELECT id FROM images i WHERE i.batch_id = b.id AND i.status = 'uploaded' AND i.deleted_at IS NULL ORDER BY position DESC LIMIT 1) AS cover_id,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'pending' AND i.created_at > ?2) AS pending_count,
       (SELECT COUNT(*) FROM images i WHERE i.batch_id = b.id AND i.status = 'pending' AND i.created_at <= ?2) AS failed_count
     FROM batches b LEFT JOIN batch_members m ON m.batch_id = b.id AND m.email = ?1
     LEFT JOIN user_settings s ON s.email = b.owner_email
     WHERE b.owner_email = ?1 OR m.email IS NOT NULL
     ORDER BY b.updated_at DESC`,
  )
    .bind(c.get("user"), staleBefore(nowIso()))
    .all<BatchRow & { role: Role; uploaded_count: number; processed_count: number; skipped_count: number; cover_id: string | null; pending_count: number; failed_count: number }>();
  return c.json({
    batches: results.map((b) => ({
      ...publicBatch(b, b.role),
      uploadedCount: b.uploaded_count,
      // processedCount includes skips, as the manifest's counts do; skippedCount is the skipped part of it.
      processedCount: b.processed_count,
      skippedCount: b.skipped_count,
      coverId: b.cover_id,
      pendingCount: b.role === "viewer" ? 0 : b.pending_count,
      failedCount: b.role === "viewer" ? 0 : b.failed_count,
    })),
  });
});

api.post("/batches", async (c) => {
  const body = await c.req.json<{ title?: string; notes?: string }>().catch(() => ({}) as { title?: string; notes?: string });
  const now = nowIso();
  const batch: BatchRow = {
    id: newId("bat"),
    owner_email: c.get("user"),
    title: text(body.title, 200) || `Batch ${now.slice(0, 16).replace("T", " ")}`,
    notes: text(body.notes, 4000),
    created_at: now,
    updated_at: now,
  };
  await c.env.DB.prepare("INSERT INTO batches (id, owner_email, title, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(batch.id, batch.owner_email, batch.title, batch.notes, batch.created_at, batch.updated_at)
    .run();
  // Read it back so deletesAt reflects the owner's retention setting.
  const created = (await batchAccess(c.env, batch.id, batch.owner_email))!;
  return c.json({ batch: publicBatch(created.batch, "owner") }, 201);
});

api.get("/batches/:id", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  const { batch, role } = access;
  const isOwner = role === "owner";
  const images = await c.env.DB.prepare(
    `SELECT * FROM images WHERE batch_id = ? ${role === "viewer" ? "AND status = 'uploaded' AND deleted_at IS NULL" : ""} ORDER BY position`,
  )
    .bind(batch.id)
    .all<ImageRow>();
  const [grants, members] = isOwner
    ? await Promise.all([
        c.env.DB.prepare("SELECT * FROM grants WHERE batch_id = ? ORDER BY created_at DESC").bind(batch.id).all<GrantRow>(),
        c.env.DB.prepare("SELECT email, role, added_at FROM batch_members WHERE batch_id = ? ORDER BY added_at").bind(batch.id).all<MemberRow>(),
      ])
    : [null, null];
  return c.json({
    batch: publicBatch(batch, role),
    ...(isOwner ? { shareRoles: ["editor", "viewer"] } : {}),
    images: images.results.map(publicImage),
    // Agent links and the member list are owner-only.
    grants: grants ? grants.results.map(publicGrant) : null,
    members: members ? members.results.map((m) => ({ email: m.email, role: m.role, addedAt: m.added_at })) : null,
  });
});

api.patch("/batches/:id", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const { batch } = access;
  const body = await c.req.json<{ title?: string; notes?: string }>();
  // Write only the fields sent: the app saves the title and the notes separately as they are
  // typed, and writing back the other field as read here could undo a save that just finished.
  const title = text(body.title, 200) || null;
  const notes = body.notes === undefined ? null : text(body.notes, 4000);
  const saved = await c.env.DB.prepare(
    "UPDATE batches SET title = COALESCE(?, title), notes = COALESCE(?, notes), updated_at = ? WHERE id = ? RETURNING title, notes",
  )
    .bind(title, notes, nowIso(), batch.id)
    .first<{ title: string; notes: string }>();
  return c.json({ batch: { id: batch.id, ...saved } });
});

api.delete("/batches/:id", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role !== "owner") return ownerOnly(c);
  await deleteBatch(c.env, access.batch.id);
  return c.json({ deleted: access.batch.id });
});

// ---------- Sharing with selected people ----------

api.post("/batches/:id/members", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role !== "owner") return ownerOnly(c);
  const body = await c.req.json<{ email?: string; role?: string }>().catch(() => ({} as { email?: string; role?: string }));
  const role = body.role ?? "editor"; // Existing API clients share with edit access.
  if (role !== "viewer" && role !== "editor") return c.json({ error: "invalid_role" }, 400);
  const email = text(body.email, 254).toLowerCase();
  if (!EMAIL.test(email)) return c.json({ error: "invalid_email" }, 400);
  if (email === access.batch.owner_email) return c.json({ error: "already_owner" }, 400);
  const now = nowIso();
  const member = await c.env.DB.prepare(
    `INSERT INTO batch_members (batch_id, email, role, added_by, added_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (batch_id, email) DO UPDATE SET role = COALESCE(?, batch_members.role) RETURNING email, role`,
  )
    .bind(access.batch.id, email, role, c.get("user"), now, body.role ?? null)
    .first();
  return c.json({ member }, 201);
});

/** The owner removes someone, or a member leaves. Takes effect on the next request. */
api.delete("/batches/:id/members/:email", async (c) => {
  const user = c.get("user");
  const access = await batchAccess(c.env, c.req.param("id"), user);
  if (!access) return notFound(c);
  const email = decodeURIComponent(c.req.param("email")).toLowerCase();
  if (access.role !== "owner" && email !== user) return ownerOnly(c);
  const result = await c.env.DB.prepare("DELETE FROM batch_members WHERE batch_id = ? AND email = ?").bind(access.batch.id, email).run();
  if (!result.meta.changes) return notFound(c);
  return c.json({ removed: email });
});

// ---------- Uploads (owner only) ----------

/**
 * Registers one selected file and returns where to PUT it. Idempotent: the
 * browser generates `clientId` once per file and reuses it on every retry, and
 * a file whose SHA-256 is already in the batch maps to the existing image.
 */
api.post("/batches/:id/uploads", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const batch = access.batch;
  const body = await c.req.json<{ clientId?: string; filename?: string; contentType?: string; bytes?: number; sha256?: string; pageOf?: string }>();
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
    let parent = null;
    if (body.pageOf !== undefined) {
      parent = await c.env.DB.prepare(
        "SELECT position FROM images WHERE batch_id = ? AND id = ? AND status = 'uploaded' AND deleted_at IS NULL",
      ).bind(batch.id, text(body.pageOf, 100)).first<{ position: number }>();
      if (!parent) return c.json({ error: "page_target_unavailable" }, 400);
    }
    try {
      // Allocate the page number at insert time, including unfinished uploads, so two
      // captures can register together. Retries and duplicates keep their original note.
      await c.env.DB.prepare(
        `INSERT INTO images (id, batch_id, client_id, position, filename, content_type, bytes, sha256, status, original_key, created_at, note)
         VALUES (?, ?2, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM images WHERE batch_id = ?2), ?, ?, ?, ?, 'pending', ?, ?,
           CASE WHEN ?10 IS NULL THEN '' ELSE (
             SELECT printf('Page %d of Photo %d', COALESCE(MAX(CAST(substr(note, 6) AS INTEGER)), 1) + 1, ?10)
             FROM images WHERE batch_id = ?2 AND instr(note || char(10),
               printf('Page %d of Photo %d', CAST(substr(note, 6) AS INTEGER), ?10) || char(10)) = 1
           ) END)`,
      )
        .bind(id, batch.id, clientId, filename, contentType, bytes, sha256, originalKey(batch.id, id), now, parent?.position ?? null)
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
  // Selecting a trashed photo again takes it back out of the trash.
  if (image.deleted_at) {
    await c.env.DB.prepare("UPDATE images SET deleted_at = NULL, deleted_by = NULL WHERE id = ?").bind(image.id).run();
    await touchBatch(c.env, batch.id);
    image = { ...image, deleted_at: null, deleted_by: null };
  }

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
api.post("/images/:id/complete", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const { image } = access;
  const large = image.bytes > IMAGES_INPUT_LIMIT;
  // Re-selecting an older large photo can fill in its missing preview, never replace one.
  if (image.status === "uploaded" && (!large || image.derivative_key)) return c.json({ image: publicImage(image) });
  if (large && (!c.req.raw.body || c.req.header("Content-Type") !== "image/jpeg" || Number(c.req.header("Content-Length")) > IMAGES_INPUT_LIMIT)) {
    return c.json({ error: "preview_required" }, 422);
  }

  const head = await c.env.PHOTOS.head(image.original_key);
  if (!head) return c.json({ error: "object_missing" }, 409);
  if (head.size !== image.bytes || (await objectSha256(c.env, image.original_key)) !== image.sha256) {
    if (image.status === "pending") await c.env.PHOTOS.delete(image.original_key);
    return c.json({ error: "object_mismatch" }, 422);
  }
  if (large) {
    // Never serve client bytes directly: re-encode and strip metadata before publishing.
    const result = await ensureDerivative(c.env, image, c.req.raw.body!);
    if ("error" in result) return c.json(result, 502);
  }
  await c.env.DB.prepare("UPDATE images SET status = 'uploaded', uploaded_at = ? WHERE id = ? AND status = 'pending'")
    .bind(nowIso(), image.id)
    .run();
  await touchBatch(c.env, image.batch_id);
  const updated = (await c.env.DB.prepare("SELECT * FROM images WHERE id = ?").bind(image.id).first<ImageRow>())!;
  // Makes the shared JPEG and, from it, the thumbnail the grid is about to ask for.
  c.executionCtx.waitUntil(thumbnail(c.env, updated));
  return c.json({ image: publicImage(updated) });
});

/**
 * Uploaded photos move to the batch's trash. Incomplete uploads have nothing
 * worth restoring and are removed immediately.
 */
api.delete("/images/:id", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const { image } = access;
  if (image.status === "pending") {
    const removed = await c.env.DB.prepare("DELETE FROM images WHERE id = ? AND status = 'pending'").bind(image.id).run();
    if (!removed.meta.changes) return c.json({ deleted: null });
    await c.env.PHOTOS.delete([image.original_key, ...(image.derivative_key ? [image.derivative_key] : [])]);
    await touchBatch(c.env, image.batch_id);
    // The incomplete upload may have been all that kept the batch from being done.
    await purgeTrashIfProcessed(c.env, image.batch_id);
    return c.json({ deleted: image.id });
  }
  // Discarding a failed import must not trash a page whose completion response was lost.
  if (c.req.query("pendingOnly") === "1") return c.json({ deleted: null });
  if (!image.deleted_at) {
    await c.env.DB.prepare("UPDATE images SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL")
      .bind(nowIso(), c.get("user"), image.id)
      .run();
    await touchBatch(c.env, image.batch_id);
    await purgeTrashIfProcessed(c.env, image.batch_id);
  }
  return c.json({ trashed: image.id });
});

api.post("/images/:id/restore", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access || !access.image.deleted_at) return notFound(c);
  await c.env.DB.prepare("UPDATE images SET deleted_at = NULL, deleted_by = NULL WHERE id = ?").bind(access.image.id).run();
  await touchBatch(c.env, access.image.batch_id);
  // A restored photo that was already processed may complete the batch.
  await purgeTrashIfProcessed(c.env, access.image.batch_id);
  const updated = await c.env.DB.prepare("SELECT * FROM images WHERE id = ?").bind(access.image.id).first<ImageRow>();
  return updated ? c.json({ image: publicImage(updated) }) : notFound(c);
});

/** Longest photo note, in characters (code points). */
export const MAX_PHOTO_NOTE = 1000;

/** Sets the photo's note, {"note": "..."}; an empty string clears it. Owners and editors. */
api.patch("/images/:id", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const body = await c.req.json<{ note?: unknown }>().catch(() => null);
  if (typeof body?.note !== "string") return c.json({ error: "invalid_note" }, 400);
  // Cut by code point so an emoji at the limit is kept whole or dropped, never split.
  const note = [...body.note.trim()].slice(0, MAX_PHOTO_NOTE).join("").trim();
  await c.env.DB.prepare("UPDATE images SET note = ? WHERE id = ?").bind(note, access.image.id).run();
  await touchBatch(c.env, access.image.batch_id);
  return c.json({ image: publicImage({ ...access.image, note }) });
});

/** Location-stripped JPEG. Owners and editors. */
api.get("/images/:id/preview", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access || access.image.status !== "uploaded") return notFound(c);
  const result = await ensureDerivative(c.env, access.image);
  if ("error" in result) return c.json(result, 502);
  const object = await c.env.PHOTOS.get(result.key);
  if (!object) return notFound(c);
  return new Response(object.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" } });
});

/** How long a browser may keep a thumbnail before asking for it again. */
const THUMBNAIL_CACHE_SECONDS = 7 * 24 * 3600;

/**
 * Small location-stripped JPEG for the photo grid and lists. Everyone who can see the preview.
 * A photo's thumbnail never changes, so the browser may keep it for a week and
 * a return visit shows the grid without downloading it again. The cost: a
 * device that already showed a thumbnail can keep showing it for up to a week
 * after its user lost access or the photo was deleted. Only this device's
 * browser may store it (private), and the full preview and original are never cached.
 */
api.get("/images/:id/thumbnail", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access || access.image.status !== "uploaded") return notFound(c);
  const result = await thumbnail(c.env, access.image);
  if ("error" in result) return c.json(result, 502);
  return new Response(result.jpeg, {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": `private, max-age=${THUMBNAIL_CACHE_SECONDS}, immutable` },
  });
});

/** Original bytes, including GPS location. Owners and editors. */
api.get("/images/:id/original", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access || access.image.status !== "uploaded") return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const { image } = access;
  const object = await c.env.PHOTOS.get(image.original_key);
  if (!object) return notFound(c);
  return new Response(object.body, {
    headers: {
      "Content-Type": image.content_type,
      "Content-Disposition": downloadDisposition("attachment", image.filename, image.id),
      "Cache-Control": "private, no-store",
    },
  });
});

/** Processed mark: PUT sets it, DELETE clears it. Owners and editors. */
api.on(["PUT", "DELETE"], "/images/:id/processed", async (c) => {
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role === "viewer") return readOnly(c);
  const mark = c.req.method === "PUT" ? await markRequest(c.req.raw) : { skipReason: null };
  if ("error" in mark) return c.json(mark, 400);
  const updated = await setProcessed(c.env, access.image.batch_id, access.image.id, c.req.method === "PUT" ? c.get("user") : null, mark.skipReason);
  if (!updated) return c.json({ error: "not_uploaded" }, 409);
  return c.json({ image: publicImage(updated) });
});

/** Local development without R2 S3 credentials: the browser PUTs through the Worker. */
api.put("/dev-upload/:id", async (c) => {
  if (!c.env.DEV_OWNER_EMAIL || !isLocalHost(new URL(c.req.url)) || c.env.R2_ACCESS_KEY_ID) return notFound(c);
  const access = await imageAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access || access.image.status !== "pending") return notFound(c);
  const { image } = access;
  if (c.req.header("content-type") !== image.content_type) return c.json({ error: "content_type_mismatch" }, 403);
  await c.env.PHOTOS.put(image.original_key, await c.req.arrayBuffer(), { httpMetadata: { contentType: image.content_type } });
  return c.body(null, 200);
});

// ---------- Agent links (owner only) ----------

api.post("/batches/:id/grants", async (c) => {
  const access = await batchAccess(c.env, c.req.param("id"), c.get("user"));
  if (!access) return notFound(c);
  if (access.role !== "owner") return ownerOnly(c);
  const body = await jsonObject(c);
  if (!body) return c.json({ error: "invalid_json" }, 400);
  const hours = body.expiresInHours === undefined ? 72 : body.expiresInHours;
  if (!validHours(hours)) return invalidExpiry(c);
  // A string such as "false" must not silently leave marking on.
  for (const flag of ["includeOriginals", "allowMarkProcessed"])
    if (body[flag] !== undefined && typeof body[flag] !== "boolean") return c.json({ error: "invalid_flag", field: flag }, 400);
  const token = newToken();
  const grant: GrantRow = {
    id: newId("grt"),
    batch_id: access.batch.id,
    label: text(body.label, 200),
    include_originals: body.includeOriginals === true ? 1 : 0,
    // On unless the owner opts out: agents working item by item need to record progress.
    can_mark_processed: body.allowMarkProcessed === false ? 0 : 1,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + hours * 3600_000).toISOString(),
    revoked_at: null,
    last_used_at: null,
  };
  await c.env.DB.prepare(
    "INSERT INTO grants (id, batch_id, token_hash, label, include_originals, can_mark_processed, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(grant.id, grant.batch_id, await sha256Hex(token), grant.label, grant.include_originals, grant.can_mark_processed, c.get("user"), grant.created_at, grant.expires_at)
    .run();
  const origin = new URL(c.req.url).origin;
  // The token is returned exactly once; only its hash is stored.
  const manifestUrl = `${origin}/a/${token}/manifest.json`;
  const instructions = agentInstructions(manifestUrl, {
    canMarkProcessed: grant.can_mark_processed === 1,
    includeOriginals: grant.include_originals === 1,
    expiresAt: grant.expires_at,
  });
  return c.json({ grant: publicGrant(grant), token, manifestUrl, instructions }, 201);
});

/**
 * Sets a link to expire expiresInHours from now, so a long agent run keeps its
 * URLs. Works on an expired link too; a revoked link stays revoked.
 */
api.patch("/grants/:id", async (c) => {
  const hours = (await jsonObject(c))?.expiresInHours;
  if (!validHours(hours)) return invalidExpiry(c);
  // Only the owner of the grant's batch can change it; anyone else sees 404.
  const row = await c.env.DB.prepare(
    `UPDATE grants SET expires_at = ? WHERE id = ? AND revoked_at IS NULL
       AND batch_id IN (SELECT id FROM batches WHERE owner_email = ?) RETURNING *`,
  )
    .bind(new Date(Date.now() + hours * 3600_000).toISOString(), c.req.param("id"), c.get("user"))
    .first<GrantRow>();
  if (!row) return notFound(c);
  return c.json({ grant: publicGrant(row) });
});

api.delete("/grants/:id", async (c) => {
  // Only the owner of the grant's batch can revoke it; anyone else sees 404.
  const result = await c.env.DB.prepare(
    `UPDATE grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL
       AND batch_id IN (SELECT id FROM batches WHERE owner_email = ?)`,
  )
    .bind(nowIso(), c.req.param("id"), c.get("user"))
    .run();
  if (!result.meta.changes) return notFound(c);
  return c.json({ revoked: c.req.param("id") });
});
