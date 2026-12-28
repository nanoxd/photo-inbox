import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearEmptyBatches, deleteExpiredBatches, purgeExpiredTrash, purgeTrashIfProcessed } from "../src/api";
import { stripJpegMetadata } from "../src/derivative";
import worker from "../src/index";
import { containsText, jpegWithLocation, otherJpeg, plainJpeg, sha256, wideJpeg } from "./fixtures";

const LOCAL = "http://localhost";
const REMOTE = "https://photos.example.com";
const ISSUER = "https://test-team.cloudflareaccess.com";

let teamKey: CryptoKey;
let teamJwk: object;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  teamKey = pair.privateKey;
  teamJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" };
});
beforeEach(() => {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json({ keys: [teamJwk] });
    return realFetch(input, init);
  });
});
afterEach(() => vi.restoreAllMocks());

/** An Access application token as Cloudflare Access would issue it. */
function accessJwt(claims: Record<string, unknown>, { aud = "test-aud", key = teamKey } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);
}

/**
 * Without `user`, calls localhost as the dev user (dev@example.com). With `user`,
 * calls the real hostname carrying a signed Access token for that email.
 */
async function call(path: string, init: RequestInit = {}, user?: string, origin?: string) {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string") headers.set("Content-Type", "application/json");
  if (user) headers.set("cf-access-jwt-assertion", await accessJwt({ email: user }));
  return exports.default.fetch(new Request((origin ?? (user ? REMOTE : LOCAL)) + path, { ...init, headers }));
}
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });

async function newBatch(title = "Shelf", user?: string) {
  return (await json(await call("/api/batches", { method: "POST", body: JSON.stringify({ title }) }, user))).body.batch.id as string;
}

/** Registers, "uploads" (writes the bytes R2 would receive from the presigned PUT), and completes a file. */
async function uploadFile(
  batchId: string,
  bytes: Uint8Array,
  clientId = crypto.randomUUID().replaceAll("-", ""),
  name = "IMG_0001.JPG",
  user?: string,
) {
  const reg = await json(
    await call(
      `/api/batches/${batchId}/uploads`,
      {
        method: "POST",
        body: JSON.stringify({ clientId, filename: name, contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
      },
      user,
    ),
  );
  expect(reg.status).toBe(200);
  if (reg.body.upload) {
    const row = await env.DB.prepare("SELECT original_key FROM images WHERE id = ?").bind(reg.body.image.id).first<{ original_key: string }>();
    await env.PHOTOS.put(row!.original_key, bytes);
    const done = await json(await call(`/api/images/${reg.body.image.id}/complete`, { method: "POST" }, user));
    expect(done.status).toBe(200);
  }
  return reg.body;
}

async function newGrant(batchId: string, extra: object = {}, user?: string) {
  return (await json(await call(`/api/batches/${batchId}/grants`, { method: "POST", body: JSON.stringify(extra) }, user))).body;
}
const agentPath = (manifestUrl: string) => new URL(manifestUrl).pathname;

describe("owner authorization", () => {
  it("rejects API and UI requests without an Access token on a real hostname", async () => {
    expect((await call("/api/batches", {}, undefined, REMOTE)).status).toBe(401);
    expect((await call("/", {}, undefined, REMOTE)).status).toBe(401);
    expect((await call("/app.js", {}, undefined, REMOTE)).status).toBe(401);
  });

  it("rejects forged, wrong-audience and email-less tokens and accepts a valid one", async () => {
    const other = await generateKeyPair("RS256");
    const me = (jwt: string) => call("/api/me", { headers: { "cf-access-jwt-assertion": jwt } }, undefined, REMOTE);
    expect((await me(await accessJwt({ email: "owner@fdp.io" }, { key: other.privateKey }))).status).toBe(401);
    expect((await me(await accessJwt({ email: "owner@fdp.io" }, { aud: "other-app" }))).status).toBe(401);
    // Service tokens have no email and therefore no per-user identity.
    expect((await me(await accessJwt({ common_name: "svc.access", sub: "" }))).status).toBe(401);
    const ok = await json(await me(await accessJwt({ email: "Owner@FDP.io" })));
    expect(ok).toEqual({ status: 200, body: { email: "owner@fdp.io" } });
  });

  it("serves the owner UI with security headers once authorized", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Photo Inbox");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("uploads", () => {
  it("returns a presigned R2 PUT with a signed Content-Type and keeps the image pending until verified", async () => {
    const batchId = await newBatch();
    const bytes = plainJpeg();
    const reg = await json(
      await call(`/api/batches/${batchId}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId: "client-0001", filename: "a.jpg", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
      }),
    );
    const url = new URL(reg.body.upload.url);
    expect(url.host).toBe("testaccount.r2.cloudflarestorage.com");
    expect(url.pathname).toMatch(/^\/photo-inbox-photos\/originals\/bat_[0-9a-f]+\/img_[0-9a-f]+$/);
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
    expect(reg.body.upload.headers).toEqual({ "Content-Type": "image/jpeg" });

    // Not uploaded yet: completing must fail and the image stays out of manifests.
    expect((await call(`/api/images/${reg.body.image.id}/complete`, { method: "POST" })).status).toBe(409);
    const grant = await newGrant(batchId);
    const manifest = await json(await call(agentPath(grant.manifestUrl)));
    expect(manifest.body.imageCount).toBe(0);
  });

  it("rejects an object whose bytes differ from the declared hash and deletes it", async () => {
    const batchId = await newBatch();
    const bytes = plainJpeg();
    const reg = await json(
      await call(`/api/batches/${batchId}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId: "client-0002", filename: "a.jpg", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
      }),
    );
    const tampered = bytes.slice();
    tampered[tampered.length - 3] ^= 0xff;
    const row = await env.DB.prepare("SELECT original_key FROM images WHERE id = ?").bind(reg.body.image.id).first<{ original_key: string }>();
    await env.PHOTOS.put(row!.original_key, tampered);
    expect((await call(`/api/images/${reg.body.image.id}/complete`, { method: "POST" })).status).toBe(422);
    expect(await env.PHOTOS.head(row!.original_key)).toBeNull();
  });

  it("does not create duplicates on retry or when the same photo is selected again", async () => {
    const batchId = await newBatch();
    const bytes = plainJpeg();
    const first = await uploadFile(batchId, bytes, "retry-client-1");
    // Retry with the same clientId after success: same image, no new upload target.
    const retry = await uploadFile(batchId, bytes, "retry-client-1");
    expect(retry.image.id).toBe(first.image.id);
    expect(retry.upload).toBeNull();
    // Same bytes picked again from the library: new clientId, same image.
    const again = await uploadFile(batchId, bytes, "retry-client-2");
    expect(again.image.id).toBe(first.image.id);
    expect(again.duplicate).toBe(true);
    const second = await uploadFile(batchId, jpegWithLocation(), "retry-client-3", "IMG_0002.JPG");
    expect(second.image.position).toBe(2);

    const { body } = await json(await call(`/api/batches/${batchId}`));
    expect(body.images.map((i: any) => i.position)).toEqual([1, 2]);
  });

  it("rejects unsupported types and reuse of a clientId for different bytes", async () => {
    const batchId = await newBatch();
    for (const [filename, contentType] of [["x.svg", "image/svg+xml"], ["x.jpg", "image/avif"], ["x.dng", ""], ["x.avif", "application/octet-stream"]]) {
      const bad = await call(`/api/batches/${batchId}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId: "client-bad", filename, contentType, bytes: 10, sha256: "a".repeat(64) }),
      });
      expect(bad.status).toBe(415);
      expect(await bad.json()).toEqual({ error: "unsupported_type" });
    }
    const heic = await json(
      await call(`/api/batches/${batchId}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId: "client-heic", filename: "IMG_1.HEIC", contentType: "", bytes: 10, sha256: "b".repeat(64) }),
      }),
    );
    expect(heic.body.image.contentType).toBe("image/heic");
    const reuse = await call(`/api/batches/${batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({ clientId: "client-heic", filename: "IMG_1.HEIC", contentType: "image/heic", bytes: 11, sha256: "c".repeat(64) }),
    });
    expect(reuse.status).toBe(409);
  });
});

describe("thumbnails", () => {
  it("serves a small JPEG without location for the photo grid, and deletes it with the batch", async () => {
    const batchId = await newBatch("Grid");
    const wide = (await uploadFile(batchId, wideJpeg(), "thumb-client-1", "WIDE.JPG")).image.id;
    const located = (await uploadFile(batchId, jpegWithLocation(), "thumb-client-2", "GPS.JPG")).image.id;

    const res = await call(`/api/images/${wide}/thumbnail`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    // The 800px-wide photo is scaled to fit 640; the full preview keeps its size.
    expect(await env.IMAGES.info(res.body!)).toMatchObject({ width: 640, height: 26 });
    const preview = await call(`/api/images/${wide}/preview`);
    expect(await env.IMAGES.info(preview.body!)).toMatchObject({ width: 800, height: 32 });
    // The batch gives the preview's size, so the photo screen can hold its space while it downloads,
    // and a preview made before sizes were recorded gets its size the next time it is served.
    const previewSize = async () => (await json(await call(`/api/batches/${batchId}`))).body.images.find((i: any) => i.id === wide).previewSize;
    expect(await previewSize()).toEqual({ width: 800, height: 32 });
    await env.DB.prepare("UPDATE images SET derivative_width = NULL, derivative_height = NULL WHERE id = ?").bind(wide).run();
    expect(await previewSize()).toBeNull();
    await (await call(`/api/images/${wide}/preview`)).arrayBuffer();
    expect(await previewSize()).toEqual({ width: 800, height: 32 });
    // A browser may keep the thumbnail for 7 days, and nothing else: not the full preview, the original, or a refusal.
    expect(res.headers.get("cache-control")).toBe("private, max-age=604800, immutable");
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    expect((await call(`/api/images/${wide}/original`)).headers.get("cache-control")).toBe("private, no-store");
    const refused = await call(`/api/images/${wide}/thumbnail`, {}, "stranger@fdp.io");
    expect(refused.status).toBe(404);
    expect(refused.headers.get("cache-control")).toBeNull();

    const small = new Uint8Array(await (await call(`/api/images/${located}/thumbnail`)).arrayBuffer());
    expect([small[0], small[1]]).toEqual([0xff, 0xd8]);
    expect(containsText(small, "GPS")).toBe(false);
    expect(containsText(small, "41.8781")).toBe(false);

    // Stored once, then served from storage.
    const stored = await env.PHOTOS.get(`thumbnails/${batchId}/${located}.jpg`);
    expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(small);
    expect(new Uint8Array(await (await call(`/api/images/${located}/thumbnail`)).arrayBuffer())).toEqual(small);

    expect((await call(`/api/batches/${batchId}`, { method: "DELETE" })).status).toBe(200);
    expect((await env.PHOTOS.list({ prefix: `thumbnails/${batchId}/` })).objects).toHaveLength(0);
  });
});

describe("agent links", () => {
  it("serves an ordered manifest and metadata-free JPEGs, and hides originals unless granted", async () => {
    const batchId = await newBatch("Donations");
    const a = await uploadFile(batchId, jpegWithLocation(), "agent-client-1", "IMG_A.JPG");
    const b = await uploadFile(batchId, plainJpeg(), "agent-client-2", "IMG_B.JPG");
    const grant = await newGrant(batchId, { label: "spreadsheet agent" });
    expect(grant.token).toMatch(/^pi_[A-Za-z0-9_-]{43}$/);
    const stored = await env.DB.prepare("SELECT token_hash FROM grants WHERE id = ?").bind(grant.grant.id).first<{ token_hash: string }>();
    expect(stored!.token_hash).not.toContain(grant.token);

    // No Access token needed, from any hostname.
    const res = await call(agentPath(grant.manifestUrl), {}, REMOTE);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const manifest = (await res.json()) as any;
    expect(manifest.schema).toBe("photo-inbox.manifest.v1");
    expect(manifest.batch.title).toBe("Donations");
    expect(manifest.access).toMatchObject({ label: "spreadsheet agent", markedBy: `agent:${grant.grant.id}` });
    expect(manifest.images.map((i: any) => [i.index, i.id, i.filename])).toEqual([
      [0, a.image.id, "IMG_A.JPG"],
      [1, b.image.id, "IMG_B.JPG"],
    ]);
    expect(manifest.images[0].original.url).toBeNull();

    const jpeg = await call(new URL(manifest.images[0].image.url).pathname, {}, REMOTE);
    expect(jpeg.status).toBe(200);
    expect(jpeg.headers.get("content-type")).toBe("image/jpeg");
    const out = new Uint8Array(await jpeg.arrayBuffer());
    expect([out[0], out[1]]).toEqual([0xff, 0xd8]);
    expect(containsText(out, "GPS")).toBe(false);
    expect(containsText(out, "41.8781")).toBe(false);
    expect(jpeg.headers.get("content-disposition")).toBe(`inline; filename="IMG_A-${a.image.id}.jpg"; filename*=UTF-8''IMG_A-${a.image.id}.jpg`);
    // The manifest lets an agent verify the JPEG it downloaded.
    const after = (await json(await call(agentPath(grant.manifestUrl), {}, REMOTE))).body.images[0].image;
    expect(after).toMatchObject({ status: "ready", bytes: out.byteLength, sha256: await sha256(out) });

    const original = await call(`${agentPath(grant.manifestUrl).replace("/manifest.json", "")}/images/${a.image.id}/original`, {}, REMOTE);
    expect(original.status).toBe(403);

    // A link for another batch cannot read this batch's images.
    const otherGrant = await newGrant(await newBatch("Other"));
    const cross = await call(`${agentPath(otherGrant.manifestUrl).replace("/manifest.json", "")}/images/${a.image.id}.jpg`, {}, REMOTE);
    expect(cross.status).toBe(404);
    // Agent links cannot reach owner APIs.
    expect((await call(`/api/batches/${batchId}`, { headers: { Authorization: `Bearer ${grant.token}` } }, REMOTE)).status).toBe(401);
  });

  it("serves originals byte-for-byte when the link includes them", async () => {
    const batchId = await newBatch();
    const bytes = jpegWithLocation();
    const img = await uploadFile(batchId, bytes, "orig-client-1");
    const grant = await newGrant(batchId, { includeOriginals: true });
    const manifest = (await json(await call(agentPath(grant.manifestUrl)))).body;
    const res = await call(new URL(manifest.images[0].original.url).pathname);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(manifest.images[0].original.sha256).toBe(img.image.sha256);
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="IMG_0001-${img.image.id}.JPG"; filename*=UTF-8''IMG_0001-${img.image.id}.JPG`);
  });

  it("stops working after revocation, expiry, or batch deletion", async () => {
    const batchId = await newBatch();
    await uploadFile(batchId, plainJpeg(), "revoke-client");
    const g1 = await newGrant(batchId);
    expect((await call(agentPath(g1.manifestUrl))).status).toBe(200);
    expect((await call(`/api/grants/${g1.grant.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await json(await call(agentPath(g1.manifestUrl)))).body.error).toBe("link_revoked");

    const g2 = await newGrant(batchId, { expiresInHours: 1 });
    await env.DB.prepare("UPDATE grants SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), g2.grant.id).run();
    const expired = await json(await call(agentPath(g2.manifestUrl)));
    expect(expired).toMatchObject({ status: 410, body: { error: "link_expired" } });
    expect(expired.body.message).toContain("marks already set are kept");

    const g3 = await newGrant(batchId);
    expect((await call(`/api/batches/${batchId}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(agentPath(g3.manifestUrl))).status).toBe(404);
    expect((await env.PHOTOS.list({ prefix: `originals/${batchId}/` })).objects).toHaveLength(0);
  });

  it("serves a compact manifest whose URL templates work like the full manifest's URLs", async () => {
    const batchId = await newBatch();
    const a = (await uploadFile(batchId, jpegWithLocation(), "compact-client-a", "A.JPG")).image.id;
    const b = (await uploadFile(batchId, plainJpeg(), "compact-client-b", "B.JPG")).image.id;
    const grant = await newGrant(batchId);
    const path = agentPath(grant.manifestUrl);
    const full = (await json(await call(path))).body;
    const compact = (await json(await call(`${path}?compact=1`))).body;
    expect(compact.schema).toBe("photo-inbox.manifest.compact.v1");
    expect(compact.access).toEqual(full.access);
    expect(compact.images).toEqual([
      { id: a, position: full.images[0].position, filename: "A.JPG", note: "", processed: null },
      { id: b, position: full.images[1].position, filename: "B.JPG", note: "", processed: null },
    ]);
    const fill = (template: string, id: string) => template.replace("{id}", id);
    expect(fill(compact.urls.image, b)).toBe(full.images[1].image.url);
    expect(fill(compact.urls.processed, b)).toBe(full.images[1].processedUrl);
    expect(compact.urls.original).toBeNull();
    // The filled-in URLs work.
    expect((await call(new URL(fill(compact.urls.image, b)).pathname)).headers.get("content-type")).toBe("image/jpeg");
    expect((await call(new URL(fill(compact.urls.processed, b)).pathname, { method: "PUT" })).status).toBe(200);
    const marked = (await json(await call(`${path}?compact=1`))).body.images[1].processed;
    expect(marked.by).toBe(`agent:${grant.grant.id}`);

    // A read-only link with originals.
    const ro = await newGrant(batchId, { allowMarkProcessed: false, includeOriginals: true });
    const roCompact = (await json(await call(`${agentPath(ro.manifestUrl)}?compact=1`))).body;
    expect(roCompact.urls.processed).toBeNull();
    const original = await call(new URL(fill(roCompact.urls.original, a)).pathname);
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(jpegWithLocation());
  });

  it("requires a sanitized preview before publishing a large original and preserves its checksum", async () => {
    const batchId = await newBatch();
    const original = new Uint8Array(20 * 1024 * 1024 + 1);
    original.set(plainJpeg());
    const hash = await sha256(original);
    const reg = await json(await call(`/api/batches/${batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({ clientId: "large-pick", filename: "large.jpg", bytes: original.length, sha256: hash }),
    }));
    const id = reg.body.image.id;
    await env.PHOTOS.put(`originals/${batchId}/${id}`, original);
    const complete = `/api/images/${id}/complete`;
    expect((await call(complete, { method: "POST" })).status).toBe(422);
    const manifest = agentPath((await newGrant(batchId)).manifestUrl);
    expect((await json(await call(manifest))).body.images).toHaveLength(0);
    const result = await json(await call(complete, {
      method: "POST", headers: { "Content-Type": "image/jpeg" }, body: jpegWithLocation(),
    }));
    expect(result.body.image).toMatchObject({ status: "uploaded", derivative: "ready", sha256: hash });
    const agent = (await json(await call(manifest))).body.images[0];
    const jpeg = new Uint8Array(await (await call(new URL(agent.image.url).pathname)).arrayBuffer());
    expect(containsText(jpeg, "GPS")).toBe(false);
    expect(agent.image.sha256).toBe(await sha256(jpeg));
    expect((await call(`/api/images/${id}/thumbnail`)).status).toBe(200);
    expect((await call(complete, { method: "POST" })).status).toBe(200);
  });

  it("says whether a failed JPEG is worth retrying", async () => {
    const batchId = await newBatch();
    const big = (await uploadFile(batchId, plainJpeg(), "fail-client-big", "BIG.JPG")).image.id;
    const gone = (await uploadFile(batchId, otherJpeg(), "fail-client-gone", "GONE.JPG")).image.id;
    // Too large for the Images binding, and an original missing from storage: neither will ever convert.
    await env.DB.prepare("UPDATE images SET bytes = ?, derivative_key = NULL WHERE id = ?").bind(30 * 1024 * 1024, big).run();
    const goneRow = await env.DB.prepare("SELECT original_key, derivative_key FROM images WHERE id = ?").bind(gone).first<any>();
    await env.PHOTOS.delete([goneRow.original_key, ...(goneRow.derivative_key ? [goneRow.derivative_key] : [])]);
    await env.DB.prepare("UPDATE images SET derivative_key = NULL WHERE id = ?").bind(gone).run();
    const base = agentPath((await newGrant(batchId)).manifestUrl).replace("/manifest.json", "");
    expect(await json(await call(`${base}/images/${big}.jpg`))).toEqual({
      status: 422,
      body: { error: "original_too_large_for_conversion", retryable: false },
    });
    expect(await json(await call(`${base}/images/${gone}.jpg`))).toEqual({ status: 422, body: { error: "original_missing", retryable: false } });
    // An id that was never in the batch is still a plain 404.
    expect((await call(`${base}/images/img_${"0".repeat(32)}.jpg`)).status).toBe(404);
  });

  it("can be extended by the batch owner, keeping the same URL, unless revoked", async () => {
    const OWNER = "alice@fdp.io";
    const batchId = await newBatch("Long run", OWNER);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: "bob@fdp.io" }) }, OWNER);
    await uploadFile(batchId, plainJpeg(), "extend-client", "E.JPG", OWNER);
    const g = await newGrant(batchId, { expiresInHours: 1 }, OWNER);
    const extend = (hours: unknown, user = OWNER, id = g.grant.id) =>
      call(`/api/grants/${id}`, { method: "PATCH", body: JSON.stringify({ expiresInHours: hours }) }, user);
    await env.DB.prepare("UPDATE grants SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), g.grant.id).run();
    expect((await call(agentPath(g.manifestUrl))).status).toBe(410);

    // An editor cannot extend it; the owner can, and the expired URL works again.
    expect((await extend(168, "bob@fdp.io")).status).toBe(404);
    // Only a JSON number counts: true, "24" and [5] are not coerced to hours.
    for (const bad of [0, -1, 721, "x", "24", true, [5], null]) expect((await json(await extend(bad))).body.error).toBe("invalid_expiry");
    for (const body of ["null", "[168]", "not json", ""])
      expect((await call(`/api/grants/${g.grant.id}`, { method: "PATCH", body }, OWNER)).status).toBe(400);
    expect((await call(agentPath(g.manifestUrl))).status).toBe(410);
    const res = await json(await extend(168));
    expect(res.status).toBe(200);
    expect(res.body.grant.active).toBe(true);
    const hoursLeft = (Date.parse(res.body.grant.expiresAt) - Date.now()) / 3600_000;
    expect(hoursLeft).toBeGreaterThan(167);
    expect(hoursLeft).toBeLessThanOrEqual(168);
    expect((await json(await call(agentPath(g.manifestUrl)))).body.access.expiresAt).toBe(res.body.grant.expiresAt);

    // Revocation is final.
    await call(`/api/grants/${g.grant.id}`, { method: "DELETE" }, OWNER);
    expect((await extend(168)).status).toBe(404);
    expect((await call(agentPath(g.manifestUrl))).status).toBe(410);
  });

  it("is only created from a strictly typed request", async () => {
    const batchId = await newBatch();
    const create = async (body: string) => json(await call(`/api/batches/${batchId}/grants`, { method: "POST", body }));
    for (const hours of ['"24"', "true", "[5]", "null", "0", "721"])
      expect((await create(`{"expiresInHours":${hours}}`)).body.error).toBe("invalid_expiry");
    // "false" is a truthy string: coercing it would leave marking on, or share originals, against the caller's intent.
    expect((await create('{"allowMarkProcessed":"false"}')).body).toEqual({ error: "invalid_flag", field: "allowMarkProcessed" });
    expect((await create('{"includeOriginals":1}')).body).toEqual({ error: "invalid_flag", field: "includeOriginals" });
    for (const body of ["null", "[]", "not json"]) expect((await create(body)).body.error).toBe("invalid_json");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM grants WHERE batch_id = ?").bind(batchId).first<{ n: number }>())!.n).toBe(0);
    const ok = await create('{"expiresInHours":24,"allowMarkProcessed":false,"includeOriginals":true}');
    expect(ok.status).toBe(201);
    expect(ok.body.grant).toMatchObject({ canMarkProcessed: false, includeOriginals: true });
  });

  it("names every download uniquely, even when photos share a filename", async () => {
    const batchId = await newBatch();
    const heic = (await uploadFile(batchId, plainJpeg(), "name-client-heic", "IMG_0001.HEIC")).image.id;
    const jpg = (await uploadFile(batchId, otherJpeg(), "name-client-jpg", "IMG_0001.JPG")).image.id;
    const accented = (await uploadFile(batchId, jpegWithLocation(), "name-client-utf8", "résumé (1).jpg")).image.id;
    const base = agentPath((await newGrant(batchId, { includeOriginals: true })).manifestUrl).replace("/manifest.json", "");
    const name = async (path: string) => (await call(path)).headers.get("content-disposition");

    // Both used to download as IMG_0001.jpg.
    const jpegNames = [await name(`${base}/images/${heic}.jpg`), await name(`${base}/images/${jpg}.jpg`)];
    expect(jpegNames).toEqual([
      `inline; filename="IMG_0001-${heic}.jpg"; filename*=UTF-8''IMG_0001-${heic}.jpg`,
      `inline; filename="IMG_0001-${jpg}.jpg"; filename*=UTF-8''IMG_0001-${jpg}.jpg`,
    ]);
    // The UTF-8 name keeps accents and parentheses; the ASCII fallback replaces them.
    expect(await name(`${base}/images/${accented}/original`)).toBe(
      `inline; filename="r_sum___1_-${accented}.jpg"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29-${accented}.jpg`,
    );
    // The owner's original download is named the same way.
    expect(await name(`/api/images/${heic}/original`)).toBe(`attachment; filename="IMG_0001-${heic}.HEIC"; filename*=UTF-8''IMG_0001-${heic}.HEIC`);
  });

  it("fills in the JPEG checksum of a photo made before checksums were recorded the next time it is served", async () => {
    const batchId = await newBatch();
    const id = (await uploadFile(batchId, jpegWithLocation(), "old-jpeg-client", "OLD.JPG")).image.id;
    const grant = await newGrant(batchId);
    const manifestImage = async () => (await json(await call(agentPath(grant.manifestUrl)))).body.images[0].image;
    // Make the JPEG and the row look like they predate migration 0009.
    await call(new URL((await manifestImage()).url).pathname);
    await env.DB.prepare("UPDATE images SET derivative_sha256 = NULL WHERE id = ?").bind(id).run();
    expect(await manifestImage()).toMatchObject({ status: "ready", sha256: null });

    const served = new Uint8Array(await (await call(new URL((await manifestImage()).url).pathname)).arrayBuffer());
    expect(await manifestImage()).toMatchObject({ status: "ready", bytes: served.byteLength, sha256: await sha256(served) });

    // The owner's preview fills it in too.
    await env.DB.prepare("UPDATE images SET derivative_sha256 = NULL WHERE id = ?").bind(id).run();
    expect((await call(`/api/images/${id}/preview`)).status).toBe(200);
    expect((await manifestImage()).sha256).toBe(await sha256(served));
  });

  it("hands the agent plain-text instructions that match what the link allows", async () => {
    const batchId = await newBatch();
    await uploadFile(batchId, plainJpeg(), "handoff-client");
    const marker = await newGrant(batchId);
    const readOnly = await newGrant(batchId, { allowMarkProcessed: false, includeOriginals: true });
    const root = (g: any) => agentPath(g.manifestUrl).replace("manifest.json", "");

    const res = await call(root(marker), {}, REMOTE);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const text = await res.text();
    // The page served at the link and the text returned at creation are the same.
    expect(text).toBe(marker.instructions.replaceAll(LOCAL, REMOTE));
    expect(text).toContain(`Manifest (JSON): ${REMOTE}${agentPath(marker.manifestUrl)}`);
    expect(text).toContain("PUT its processedUrl");
    expect(text).toContain("Originals are not shared");
    // Per-photo errors are skipped; only link errors stop the run.
    expect(text).toContain("410 photo_removed, or 404 for one photo");
    expect(text).toContain("extend the link");
    expect(text).toContain("?processed=false&limit=50 and follow next");
    expect(text).toContain("GET the manifest with ?processed=false again (no after)");
    expect(text).toContain('{"outcome":"skipped","reason":"..."}');

    const bare = await call(root(marker).slice(0, -1), { redirect: "manual" });
    expect([bare.status, bare.headers.get("location")]).toEqual([301, root(marker)]);

    const ro = readOnly.instructions;
    expect(ro).toContain("is read-only");
    expect(ro).not.toContain("PUT its processedUrl");
    expect(ro).toContain("original.url has the unchanged original");

    // An expired link explains itself instead of serving instructions.
    await env.DB.prepare("UPDATE grants SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), marker.grant.id).run();
    expect((await call(root(marker))).status).toBe(410);
  });

  it("filters and pages the manifest so an agent can fetch only the photos it still needs", async () => {
    const batchId = await newBatch();
    // Distinct bytes per photo (a trailing byte after the JPEG), so none are deduplicated.
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push((await uploadFile(batchId, Uint8Array.from([...plainJpeg(), n]), `page-client-${n}`, `P${n}.JPG`)).image.id);
    const [p0, p1, p2, p3, p4] = ids;
    await call(`/api/images/${p0}`, { method: "DELETE" });
    await call(`/api/images/${p2}/processed`, { method: "PUT" });
    const grant = await newGrant(batchId);
    const page = async (query: string) => (await json(await call(agentPath(grant.manifestUrl) + query))).body;
    const view = (m: any) => m.images.map((i: any) => [i.id, i.index]);

    const first = await page("?processed=false&limit=2");
    // index counts every live photo (p0 is trashed), not only the filtered ones.
    expect(view(first)).toEqual([
      [p1, 0],
      [p3, 2],
    ]);
    expect(first.counts).toEqual({ total: 4, processed: 1, skipped: 0, unprocessed: 3 });
    expect(first.imageCount).toBe(2);
    const second = await page(new URL(first.next).search);
    expect(view(second)).toEqual([[p4, 3]]);
    expect(second.next).toBeNull();

    expect(view(await page("?processed=true"))).toEqual([[p2, 1]]);
    const p3Position = first.images[1].position;
    expect(view(await page(`?after=${p3Position}`))).toEqual([[p4, 3]]);
    // No filters: the whole batch, as before.
    expect((await page("")).images.map((i: any) => i.id)).toEqual([p1, p2, p3, p4]);
    expect((await page("")).next).toBeNull();
    // An exact last page has no next.
    expect((await page("?limit=4")).next).toBeNull();

    for (const bad of ["?processed=no", "?limit=0", "?limit=501", "?limit=2.5", "?after=-1"]) {
      expect((await call(agentPath(grant.manifestUrl) + bad)).status).toBe(400);
    }

    // Compact pages carry next and counts too, and next keeps compact=1.
    const compact = await page("?compact=1&processed=false&limit=2");
    expect(compact.schema).toBe("photo-inbox.manifest.compact.v1");
    expect(compact.images.map((i: any) => i.id)).toEqual([p1, p3]);
    expect(compact.counts).toEqual({ total: 4, processed: 1, skipped: 0, unprocessed: 3 });
    expect(new URL(compact.next).searchParams.get("compact")).toBe("1");
    expect((await page(new URL(compact.next).search)).images.map((i: any) => i.id)).toEqual([p4]);
  });

  it("lets an agent resume with processed=false when a photo lands behind its cursor", async () => {
    const batchId = await newBatch();
    // A slow upload is registered first, so it gets the lowest position, but completes last.
    const bytes = Uint8Array.from([...plainJpeg(), 42]);
    const reg = await json(
      await call(`/api/batches/${batchId}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId: "late-client-slow", filename: "SLOW.JPG", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
      }),
    );
    const slow = reg.body.image.id as string;
    const fast = [];
    for (let n = 0; n < 2; n++) fast.push((await uploadFile(batchId, Uint8Array.from([...plainJpeg(), n]), `late-client-fast-${n}`, `FAST${n}.JPG`)).image.id);
    const grant = await newGrant(batchId);
    const page = async (query: string) => (await json(await call(agentPath(grant.manifestUrl) + query))).body;

    const first = await page("?processed=false&limit=2");
    expect(first.images.map((i: any) => i.id)).toEqual(fast);
    for (const id of fast) await call(new URL(first.images.find((i: any) => i.id === id).processedUrl).pathname, { method: "PUT" });

    const row = await env.DB.prepare("SELECT original_key FROM images WHERE id = ?").bind(slow).first<{ original_key: string }>();
    await env.PHOTOS.put(row!.original_key, bytes);
    expect((await call(`/api/images/${slow}/complete`, { method: "POST" })).status).toBe(200);

    // The pass is over, yet counts shows work left; fetching processed=false again without after finds it.
    const end = await page(new URL(first.next ?? `${grant.manifestUrl}?processed=false&limit=2&after=${first.images[1].position}`).search);
    expect(end.images).toEqual([]);
    expect(end.counts.unprocessed).toBe(1);
    expect((await page("?processed=false&limit=2")).images.map((i: any) => i.id)).toEqual([slow]);
  });

  it("rejects malformed and unknown tokens", async () => {
    expect((await call("/a/nope/manifest.json")).status).toBe(404);
    expect((await call(`/a/pi_${"A".repeat(43)}/manifest.json`)).status).toBe(404);
  });
});

describe("per-user isolation and sharing", () => {
  const ALICE = "alice@fdp.io";
  const BOB = "bob@fdp.io";
  const CAROL = "carol@fdp.io";

  /** Alice's batch with one uploaded image, one pending image, and an agent link. */
  async function aliceBatch() {
    const batchId = await newBatch("Alice private", ALICE);
    const img = await uploadFile(batchId, plainJpeg(), "alice-up-1", "IMG_A.JPG", ALICE);
    const bytes = jpegWithLocation();
    const pending = await json(
      await call(
        `/api/batches/${batchId}/uploads`,
        {
          method: "POST",
          body: JSON.stringify({ clientId: "alice-pend-1", filename: "IMG_P.JPG", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
        },
        ALICE,
      ),
    );
    const grant = await newGrant(batchId, {}, ALICE);
    return { batchId, imageId: img.image.id as string, pendingId: pending.body.image.id as string, grant };
  }

  /** Every batch and image operation, as `user`, with its response status. */
  async function statuses(user: string, { batchId, imageId, grant }: Awaited<ReturnType<typeof aliceBatch>>) {
    const bytes = plainJpeg();
    const upload = JSON.stringify({ clientId: "intruder-1", filename: "x.jpg", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) });
    const s = async (path: string, init: RequestInit = {}) => (await call(path, init, user)).status;
    return {
      get: await s(`/api/batches/${batchId}`),
      patch: await s(`/api/batches/${batchId}`, { method: "PATCH", body: JSON.stringify({ title: "pwned" }) }),
      upload: await s(`/api/batches/${batchId}/uploads`, { method: "POST", body: upload }),
      complete: await s(`/api/images/${imageId}/complete`, { method: "POST" }),
      preview: await s(`/api/images/${imageId}/preview`),
      thumbnail: await s(`/api/images/${imageId}/thumbnail`),
      original: await s(`/api/images/${imageId}/original`),
      deleteImage: await s(`/api/images/${imageId}`, { method: "DELETE" }),
      createGrant: await s(`/api/batches/${batchId}/grants`, { method: "POST", body: "{}" }),
      revokeGrant: await s(`/api/grants/${grant.grant.id}`, { method: "DELETE" }),
      addMember: await s(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: CAROL }) }),
      deleteBatch: await s(`/api/batches/${batchId}`, { method: "DELETE" }),
    };
  }

  it("keeps a batch invisible to other signed-in users", async () => {
    const alice = await aliceBatch();
    const { body } = await json(await call("/api/batches", {}, BOB));
    expect(body.batches.map((b: any) => b.id)).not.toContain(alice.batchId);
    const all = await statuses(BOB, alice);
    expect(Object.values(all).every((status) => status === 404), JSON.stringify(all)).toBe(true);
    // Nothing changed for Alice.
    const mine = (await json(await call(`/api/batches/${alice.batchId}`, {}, ALICE))).body;
    expect(mine.batch.title).toBe("Alice private");
    expect(mine.images).toHaveLength(2);
    expect(mine.members).toEqual([]);
    expect(mine.grants[0].active).toBe(true);
  });

  it("gives a viewer live previews and processing status without granting edits or originals", async () => {
    const batch = await aliceBatch();
    const path = `/api/batches/${batch.batchId}`;
    await call(`${path}/members`, { method: "POST", body: JSON.stringify({ email: BOB, role: "viewer" }) }, ALICE);
    // Omitting the role defaults only a new share; it must not promote an existing viewer.
    const repeated = await json(await call(`${path}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE));
    expect(repeated.body.member.role).toBe("viewer");
    expect(await statuses(BOB, batch)).toEqual({ get: 200, preview: 200, thumbnail: 200, original: 403, patch: 403, upload: 403,
      complete: 403, deleteImage: 403, createGrant: 403, revokeGrant: 404, addMember: 403, deleteBatch: 403 });
    expect((await call(`/api/images/${batch.imageId}/processed`, { method: "PUT" }, BOB)).status).toBe(403);
    const view = (await json(await call(path, {}, BOB))).body;
    expect(view.images.map((img: any) => img.id)).toEqual([batch.imageId]);
    expect(view.members).toBeNull();
    expect(view.grants).toBeNull();
    await call(`/api/images/${batch.imageId}`, { method: "DELETE" }, ALICE);
    expect((await json(await call(path, {}, BOB))).body.images).toEqual([]);
    expect((await call(`/api/images/${batch.imageId}/preview`, {}, BOB)).status).toBe(404);
    expect((await call(`/api/images/${batch.imageId}/restore`, { method: "POST" }, BOB)).status).toBe(404);
  });

  it("defaults new shares to editor without granting owner permissions", async () => {
    const alice = await aliceBatch();
    const added = await json(await call(`/api/batches/${alice.batchId}/members`, { method: "POST", body: JSON.stringify({ email: " Bob@FDP.io " }) }, ALICE));
    expect(added).toEqual({ status: 201, body: { member: { email: BOB, role: "editor" } } });

    const list = (await json(await call("/api/batches", {}, BOB))).body.batches;
    expect(list.find((b: any) => b.id === alice.batchId)).toMatchObject({ role: "editor", ownerEmail: ALICE, uploadedCount: 1, pendingCount: 1, processedCount: 0, coverId: alice.imageId });
    const view = (await json(await call(`/api/batches/${alice.batchId}`, {}, BOB))).body;
    expect(view.images.map((i: any) => i.id)).toEqual([alice.imageId, alice.pendingId]);
    expect(view.grants).toBeNull();
    expect(view.members).toBeNull();

    // Bob uploads a new photo through the full register → PUT → verify flow.
    const bobs = await uploadFile(alice.batchId, otherJpeg(), "bob-up-1", "IMG_BOB.JPG", BOB);
    expect(bobs.image.position).toBe(3);
    // A stale queue can still offer Discard after a page finished. It must stay live.
    expect((await call(`/api/images/${bobs.image.id}?pendingOnly=1`, { method: "DELETE" }, BOB)).status).toBe(200);
    // Bob moves Alice's photo to the trash and discards her incomplete upload, which is removed outright.
    expect((await call(`/api/images/${alice.imageId}`, { method: "DELETE" }, BOB)).status).toBe(200);
    expect((await call(`/api/images/${alice.pendingId}?pendingOnly=1`, { method: "DELETE" }, BOB)).status).toBe(200);
    expect(await env.DB.prepare("SELECT id FROM images WHERE id = ?").bind(alice.pendingId).first()).toBeNull();

    // Alice and the existing agent link see Bob's changes.
    const aliceView = (await json(await call(`/api/batches/${alice.batchId}`, {}, ALICE))).body;
    expect(aliceView.images.map((i: any) => [i.id, i.trashed?.by ?? null])).toEqual([
      [alice.imageId, BOB],
      [bobs.image.id, null],
    ]);
    const manifest = (await json(await call(agentPath(alice.grant.manifestUrl)))).body;
    expect(manifest.images.map((i: any) => i.id)).toEqual([bobs.image.id]);

    // Bob renames the batch and edits its notes; Alice and the agent manifest see it.
    const patched = await json(
      await call(`/api/batches/${alice.batchId}`, { method: "PATCH", body: JSON.stringify({ title: "Shelf (Bob)", notes: "Count by shelf" }) }, BOB),
    );
    expect(patched).toEqual({ status: 200, body: { batch: { id: alice.batchId, title: "Shelf (Bob)", notes: "Count by shelf" } } });
    expect((await json(await call(`/api/batches/${alice.batchId}`, {}, ALICE))).body.batch).toMatchObject({ title: "Shelf (Bob)", notes: "Count by shelf" });
    expect((await json(await call(agentPath(alice.grant.manifestUrl)))).body.batch.title).toBe("Shelf (Bob)");

    // Originals, GPS included, are byte-for-byte what was uploaded.
    const original = await call(`/api/images/${bobs.image.id}/original`, {}, BOB);
    expect(original.status).toBe(200);
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(otherJpeg());

    // Deleting the batch, sharing and agent links stay with the owner.
    const s = async (path: string, init: RequestInit = {}) => (await call(path, init, BOB)).status;
    expect({
      createGrant: await s(`/api/batches/${alice.batchId}/grants`, { method: "POST", body: "{}" }),
      revokeGrant: await s(`/api/grants/${alice.grant.grant.id}`, { method: "DELETE" }),
      addMember: await s(`/api/batches/${alice.batchId}/members`, { method: "POST", body: JSON.stringify({ email: CAROL }) }),
      deleteBatch: await s(`/api/batches/${alice.batchId}`, { method: "DELETE" }),
    }).toEqual({ createGrant: 403, revokeGrant: 404, addMember: 403, deleteBatch: 403 });
    expect((await call(`/api/batches/${alice.batchId}`, {}, ALICE)).status).toBe(200);

    // Carol was never added.
    expect((await call(`/api/batches/${alice.batchId}`, {}, CAROL)).status).toBe(404);
  });

  it("removes access immediately when the owner unshares or a member leaves", async () => {
    const alice = await aliceBatch();
    for (const email of [BOB, CAROL]) {
      await call(`/api/batches/${alice.batchId}/members`, { method: "POST", body: JSON.stringify({ email }) }, ALICE);
    }
    expect((await call(`/api/images/${alice.imageId}/preview`, {}, BOB)).status).toBe(200);
    // A member cannot remove someone else.
    expect((await call(`/api/batches/${alice.batchId}/members/${encodeURIComponent(CAROL)}`, { method: "DELETE" }, BOB)).status).toBe(403);

    expect((await call(`/api/batches/${alice.batchId}/members/${encodeURIComponent(BOB)}`, { method: "DELETE" }, ALICE)).status).toBe(200);
    expect((await call(`/api/batches/${alice.batchId}`, {}, BOB)).status).toBe(404);
    expect((await call(`/api/images/${alice.imageId}/preview`, {}, BOB)).status).toBe(404);
    expect((await json(await call("/api/batches", {}, BOB))).body.batches.map((b: any) => b.id)).not.toContain(alice.batchId);
    // Including every photo operation he could do while it was shared.
    const after = await statuses(BOB, alice);
    expect(Object.values(after).every((status) => status === 404), JSON.stringify(after)).toBe(true);

    // Carol leaves on her own.
    expect((await call(`/api/batches/${alice.batchId}/members/${encodeURIComponent(CAROL)}`, { method: "DELETE" }, CAROL)).status).toBe(200);
    expect((await call(`/api/batches/${alice.batchId}`, {}, CAROL)).status).toBe(404);
    expect((await json(await call(`/api/batches/${alice.batchId}`, {}, ALICE))).body.members).toEqual([]);
  });

  it("rejects sharing with the owner or an invalid address", async () => {
    const { batchId } = await aliceBatch();
    const add = (email: string) => call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email }) }, ALICE);
    expect((await add("ALICE@fdp.io")).status).toBe(400);
    expect((await add("not-an-email")).status).toBe(400);
  });
});

describe("processed mark", () => {
  const ALICE = "alice@fdp.io";
  const BOB = "bob@fdp.io";

  async function setup() {
    const batchId = await newBatch("Mark", ALICE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE);
    const a = await uploadFile(batchId, plainJpeg(), "mark-client-a", "A.JPG", ALICE);
    const b = await uploadFile(batchId, otherJpeg(), "mark-client-b", "B.JPG", ALICE);
    return { batchId, a: a.image.id as string, b: b.image.id as string };
  }
  const mark = (imageId: string, method: "PUT" | "DELETE", user?: string) => call(`/api/images/${imageId}/processed`, { method }, user);
  const processedIn = async (manifestUrl: string) =>
    Object.fromEntries((await json(await call(agentPath(manifestUrl)))).body.images.map((i: any) => [i.id, i.processed?.by ?? null]));

  it("is set and cleared by the owner and shared people, but not by outsiders", async () => {
    const { batchId, a, b } = await setup();
    const first = await json(await mark(a, "PUT", BOB));
    expect(first.status).toBe(200);
    expect(first.body.image.processed.by).toBe(BOB);
    // A retry, or someone else marking it again, keeps the first mark.
    const again = await json(await mark(a, "PUT", ALICE));
    expect(again.body.image.processed).toEqual(first.body.image.processed);
    expect((await mark(b, "PUT", "carol@fdp.io")).status).toBe(404);

    const grant = await newGrant(batchId, {}, ALICE);
    expect(await processedIn(grant.manifestUrl)).toEqual({ [a]: BOB, [b]: null });
    expect((await mark(a, "DELETE", ALICE)).status).toBe(200);
    expect(await processedIn(grant.manifestUrl)).toEqual({ [a]: null, [b]: null });
  });

  it("can be set by an agent through a link unless the owner opted out", async () => {
    const { batchId, a, b } = await setup();
    const readOnly = await newGrant(batchId, { allowMarkProcessed: false }, ALICE);
    // Marking is on unless the owner opts out.
    const marker = await newGrant(batchId, {}, ALICE);
    expect(marker.grant.canMarkProcessed).toBe(true);
    expect(readOnly.grant.canMarkProcessed).toBe(false);

    const ro = (await json(await call(agentPath(readOnly.manifestUrl)))).body;
    expect(ro.access).toMatchObject({ readOnly: true, canMarkProcessed: false });
    expect(ro.images[0].processedUrl).toBeNull();
    const roBase = agentPath(readOnly.manifestUrl).replace("/manifest.json", "");
    expect((await call(`${roBase}/images/${a}/processed`, { method: "PUT" })).status).toBe(403);

    const m = (await json(await call(agentPath(marker.manifestUrl)))).body;
    expect(m.access).toMatchObject({ readOnly: false, canMarkProcessed: true, markedBy: `agent:${marker.grant.id}`, label: "" });
    const url = new URL(m.images[1].processedUrl).pathname;
    expect(url).toBe(`${agentPath(marker.manifestUrl).replace("/manifest.json", "")}/images/${b}/processed`);
    const put = await json(await call(url, { method: "PUT" }));
    expect(put).toMatchObject({ status: 200, body: { id: b, processed: { by: m.access.markedBy } } });
    // Another link sees the mark as someone else's.
    expect(ro.access.markedBy).not.toBe(m.access.markedBy);
    expect(await processedIn(readOnly.manifestUrl)).toEqual({ [a]: null, [b]: `agent:${marker.grant.id}` });
    // The owner sees who marked it.
    const view = (await json(await call(`/api/batches/${batchId}`, {}, ALICE))).body;
    expect(view.images.find((i: any) => i.id === b).processed.by).toBe(`agent:${marker.grant.id}`);
    expect((await json(await call(url, { method: "DELETE" }))).body.processed).toBeNull();

    // It cannot reach photos in other batches, originals it was not given, or anything else.
    const other = await newBatch("Other", ALICE);
    const foreign = await uploadFile(other, jpegWithLocation(), "mark-foreign", "F.JPG", ALICE);
    const base = agentPath(marker.manifestUrl).replace("/manifest.json", "");
    expect((await call(`${base}/images/${foreign.image.id}/processed`, { method: "PUT" })).status).toBe(404);
    expect((await call(`${base}/images/${a}/original`)).status).toBe(403);
    expect((await call(`${base}/images/${a}`, { method: "DELETE" })).status).toBe(404);

    // Revoking the link stops writes too.
    await call(`/api/grants/${marker.grant.id}`, { method: "DELETE" }, ALICE);
    expect((await call(url, { method: "PUT" })).status).toBe(410);
    expect(await processedIn(readOnly.manifestUrl)).toEqual({ [a]: null, [b]: null });
  });

  it("records a skip with its reason, which counts as handled", async () => {
    const { batchId, a, b } = await setup();
    const grant = await newGrant(batchId, {}, ALICE);
    const base = agentPath(grant.manifestUrl).replace("/manifest.json", "");
    const put = (id: string, body?: unknown) => call(`${base}/images/${id}/processed`, { method: "PUT", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    for (const bad of [{ outcome: "skipped" }, { outcome: "skipped", reason: "  " }, { outcome: "later" }]) {
      expect(await json(await put(a, bad))).toMatchObject({ status: 400 });
    }
    for (const raw of ["{", "null", "[]", "5", '"skipped"', JSON.stringify({ outcome: "skipped", reason: "x".repeat(20_000) })]) {
      expect((await call(`${base}/images/${a}/processed`, { method: "PUT", body: raw })).status).toBe(400);
      expect((await call(`/api/images/${a}/processed`, { method: "PUT", body: raw }, ALICE)).status).toBe(400);
    }
    // A long reason is cut at 500 characters without splitting an emoji.
    const long = await json(await put(b, { outcome: "skipped", reason: "a".repeat(499) + "😀😀" }));
    expect(long.body.processed.reason).toBe("a".repeat(499) + "😀");
    await call(`${base}/images/${b}/processed`, { method: "DELETE" });
    expect(await processedIn(grant.manifestUrl)).toEqual({ [a]: null, [b]: null });

    const skipped = await json(await put(a, { outcome: "skipped", reason: "Blurry, can't read the label" }));
    expect(skipped.body.processed).toMatchObject({ by: `agent:${grant.grant.id}`, outcome: "skipped", reason: "Blurry, can't read the label" });
    // The compact manifest shows the same mark.
    const compact = (await json(await call(`${agentPath(grant.manifestUrl)}?compact=1`))).body;
    expect(compact.images.find((i: any) => i.id === a).processed).toEqual(skipped.body.processed);
    // A later done mark (a retry, or someone else) keeps the first mark whole.
    expect((await json(await put(a))).body.processed).toEqual(skipped.body.processed);
    // People on the batch see the skip and its reason, and can skip too.
    const view = (await json(await call(`/api/batches/${batchId}`, {}, BOB))).body;
    expect(view.images.find((i: any) => i.id === a).processed).toEqual(skipped.body.processed);
    const done = await json(await mark(b, "PUT", BOB));
    expect(done.body.image.processed).toMatchObject({ by: BOB, outcome: "done", reason: null });
    // A skip counts as processed for agents, and both counts say how much of that was skipped.
    expect((await json(await call(agentPath(grant.manifestUrl)))).body.counts).toEqual({ total: 2, processed: 2, skipped: 1, unprocessed: 0 });
    const listed = (await json(await call("/api/batches", {}, BOB))).body.batches.find((x: any) => x.id === batchId);
    expect(listed).toMatchObject({ uploadedCount: 2, processedCount: 2, skippedCount: 1 });

    // Clearing a skip clears its reason, so the photo can be marked done afterwards.
    await call(`${base}/images/${a}/processed`, { method: "DELETE" });
    expect((await json(await put(a))).body.processed).toMatchObject({ outcome: "done", reason: null });

    // A skip is handled, but only done marks empty the trash (nanoxd's call), so an agent
    // that skips photos it could not handle never permanently deletes anything.
    const exists = async (id: string) => (await env.DB.prepare("SELECT 1 FROM images WHERE id = ?").bind(id).first()) !== null;
    const skipAs = (id: string, reason: string) =>
      call(`/api/images/${id}/processed`, { method: "PUT", body: JSON.stringify({ outcome: "skipped", reason }) }, ALICE);
    const c = (await uploadFile(batchId, jpegWithLocation(), "skip-client-c", "C.JPG", ALICE)).image.id;
    const d = (await uploadFile(batchId, Uint8Array.from([...plainJpeg(), 9]), "skip-client-d", "D.JPG", ALICE)).image.id;
    const e = (await uploadFile(batchId, Uint8Array.from([...plainJpeg(), 10]), "skip-client-e", "E.JPG", ALICE)).image.id;
    await call(`/api/images/${c}`, { method: "DELETE" }, ALICE);
    // a and b are done; skipping d leaves e unmarked: the trash stays.
    expect((await json(await skipAs(d, "Duplicate"))).body.image.processed).toMatchObject({ outcome: "skipped", reason: "Duplicate" });
    // One skipped, the rest done: still kept. Trashing the last unmarked photo does not purge either.
    await call(`/api/images/${e}`, { method: "DELETE" }, ALICE);
    expect([await exists(c), await exists(e)]).toEqual([true, true]);
    // Every live photo skipped: kept.
    for (const id of [a, b]) {
      await call(`/api/images/${id}/processed`, { method: "DELETE" }, ALICE);
      await skipAs(id, "Download failed");
    }
    expect(await processedIn(grant.manifestUrl)).toEqual({ [a]: `alice@fdp.io`, [b]: `alice@fdp.io`, [d]: `alice@fdp.io` });
    // The hourly job keeps it too.
    await purgeTrashIfProcessed(env, null);
    expect([await exists(c), await exists(e)]).toEqual([true, true]);
    // Clearing the skips and marking every photo done empties the trash.
    for (const id of [a, b, d]) {
      await call(`/api/images/${id}/processed`, { method: "DELETE" }, ALICE);
      expect((await call(`/api/images/${id}/processed`, { method: "PUT" }, ALICE)).status).toBe(200);
    }
    expect([await exists(c), await exists(e)]).toEqual([false, false]);
  });
});

describe("photo note", () => {
  const ALICE = "alice@fdp.io";
  const BOB = "bob@fdp.io";
  const VIC = "vic@fdp.io";
  const setNote = (imageId: string, body: unknown, user?: string) =>
    call(`/api/images/${imageId}`, { method: "PATCH", body: JSON.stringify(body) }, user);

  it("numbers pending pages under their first photo without relabeling duplicates", async () => {
    const batch = await newBatch();
    const first = (await uploadFile(batch, plainJpeg())).image;
    const register = async (clientId: string, bytes: Uint8Array, pageOf = first.id) =>
      json(await call(`/api/batches/${batch}/uploads`, {
        method: "POST",
        body: JSON.stringify({ clientId, pageOf, filename: "page.jpg", bytes: bytes.length, sha256: await sha256(bytes) }),
      }));
    const foreign = (await uploadFile(await newBatch(), plainJpeg())).image;
    expect((await register("page-two", otherJpeg(), foreign.id)).status).toBe(400);
    const second = (await register("page-two", otherJpeg())).body.image;
    expect(second.note).toBe("Page 2 of Photo 1");
    expect((await setNote(second.id, { note: "Page 2 of Photo 1\nItemized" })).status).toBe(200);
    expect((await register("duplicate", otherJpeg())).body.image.note).toBe("Page 2 of Photo 1\nItemized");
    expect((await register("page-three", wideJpeg())).body.image.note).toBe("Page 3 of Photo 1");
  });

  it("is written by owners and editors and read by viewers and agents", async () => {
    const batchId = await newBatch("Notes", ALICE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: VIC, role: "viewer" }) }, ALICE);
    const a = (await uploadFile(batchId, plainJpeg(), "note-client-a", "image.jpg", ALICE)).image.id;
    const b = (await uploadFile(batchId, otherJpeg(), "note-client-b", "image.jpg", ALICE)).image.id;
    await env.DB.prepare("UPDATE batches SET updated_at = ? WHERE id = ?").bind("2026-01-01T00:00:00.000Z", batchId).run();

    const set = await json(await setNote(a, { note: "  The left one is the gift.  " }, BOB));
    expect(set.status).toBe(200);
    expect(set.body.image.note).toBe("The left one is the gift.");
    // Writing a note is activity on the batch.
    const batch = (await json(await call(`/api/batches/${batchId}`, {}, ALICE))).body;
    expect(batch.batch.updatedAt > "2026-01-01T00:00:00.000Z").toBe(true);
    // The photo grid shows each note from this response, without a request per photo.
    expect(batch.images.map((i: any) => [i.id, i.note])).toEqual([[a, "The left one is the gift."], [b, ""]]);

    expect((await setNote(a, { note: "mine now" }, VIC)).status).toBe(403);
    expect((await setNote(a, { note: "mine now" }, "carol@fdp.io")).status).toBe(404);
    expect((await setNote(a, { note: 5 }, ALICE)).status).toBe(400);
    expect((await setNote(a, {}, ALICE)).status).toBe(400);
    const viewer = (await json(await call(`/api/batches/${batchId}`, {}, VIC))).body;
    expect(viewer.images.map((i: any) => [i.id, i.note])).toEqual([[a, "The left one is the gift."], [b, ""]]);

    const grant = await newGrant(batchId, { allowMarkProcessed: false }, ALICE);
    const notesIn = async (query: string) =>
      (await json(await call(`${agentPath(grant.manifestUrl)}${query}`))).body.images.map((i: any) => [i.id, i.note]);
    expect(await notesIn("")).toEqual([[a, "The left one is the gift."], [b, ""]]);
    expect(await notesIn("?compact=1")).toEqual([[a, "The left one is the gift."], [b, ""]]);
    expect(grant.instructions).toContain("A photo's note, when not empty, is their context for that one photo");

    // Long notes are cut at a whole character; an empty string clears the note.
    const long = await json(await setNote(b, { note: "x".repeat(999) + "😀😀" }, ALICE));
    expect(long.body.image.note).toBe("x".repeat(999) + "😀");
    expect((await json(await setNote(a, { note: "" }, ALICE))).body.image.note).toBe("");
    expect(await notesIn("")).toEqual([[a, ""], [b, "x".repeat(999) + "😀"]]);
  });
});

describe("batch details", () => {
  it("saves the title and the notes independently, even when both saves arrive at once", async () => {
    const batchId = await newBatch("Shelf");
    const patch = (body: object) => call(`/api/batches/${batchId}`, { method: "PATCH", body: JSON.stringify(body) });
    for (let i = 0; i < 5; i++) {
      await Promise.all([patch({ title: `Shelf ${i}` }), patch({ notes: `Row ${i}` })]);
      const saved = (await json(await call(`/api/batches/${batchId}`))).body.batch;
      expect([saved.title, saved.notes]).toEqual([`Shelf ${i}`, `Row ${i}`]);
    }
    // An empty title keeps the old one; empty notes clear them.
    expect((await json(await patch({ title: " ", notes: "" }))).body.batch).toEqual({ id: batchId, title: "Shelf 4", notes: "" });
  });
});

describe("batch retention", () => {
  const ALICE = "alice@fdp.io";
  const BOB = "bob@fdp.io";
  const DAY = 24 * 3600_000;
  const setRetention = (retentionDays: unknown, user = ALICE) =>
    call("/api/settings", { method: "PUT", body: JSON.stringify({ retentionDays }) }, user);
  const backdate = (batchId: string, days: number) =>
    env.DB.prepare("UPDATE batches SET created_at = ?1, updated_at = ?1 WHERE id = ?2").bind(new Date(Date.now() - days * DAY).toISOString(), batchId).run();
  const batchView = async (batchId: string, user: string) => (await json(await call(`/api/batches/${batchId}`, {}, user))).body.batch;

  it("defaults to never and rejects invalid periods", async () => {
    expect((await json(await call("/api/settings", {}, "new-user@fdp.io"))).body).toEqual({ retentionDays: null });
    const batchId = await newBatch("Keep", "new-user@fdp.io");
    await backdate(batchId, 5000);
    expect((await batchView(batchId, "new-user@fdp.io")).deletesAt).toBeNull();
    expect(await deleteExpiredBatches(env, new Date(Date.now() + 100_000 * DAY).toISOString())).not.toContain(batchId);
    for (const bad of [0, 3651, 1.5, "30", -1]) expect((await setRetention(bad, "new-user@fdp.io")).status).toBe(400);
    expect((await setRetention(3650, "new-user@fdp.io")).status).toBe(200);
    expect((await setRetention(null, "new-user@fdp.io")).status).toBe(200);
  });

  it("shows the owner's deletion date to the owner and shared people, from the batch's creation when nothing happened since", async () => {
    const batchId = await newBatch("Dated", ALICE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE);
    expect((await json(await setRetention(30))).body).toEqual({ retentionDays: 30 });
    const created = (await batchView(batchId, ALICE)).createdAt;
    const expected = new Date(Date.parse(created) + 30 * DAY).toISOString();
    expect((await batchView(batchId, ALICE)).deletesAt).toBe(expected);
    expect((await batchView(batchId, BOB)).deletesAt).toBe(expected);
    const listed = (await json(await call("/api/batches", {}, BOB))).body.batches.find((b: any) => b.id === batchId);
    expect(listed.deletesAt).toBe(expected);
    // New batches report it immediately; the shared person's own setting does not apply.
    expect((await json(await call("/api/batches", { method: "POST", body: "{}" }, ALICE))).body.batch.deletesAt).not.toBeNull();
    await setRetention(1, BOB);
    expect((await batchView(batchId, BOB)).deletesAt).toBe(expected);
    await setRetention(null, BOB);
    await setRetention(null);
  });

  it("permanently deletes only the owner's batches that passed the period", async () => {
    await setRetention(7);
    const old = await newBatch("Old", ALICE);
    const fresh = await newBatch("Fresh", ALICE);
    const bobsOld = await newBatch("Bob old", BOB); // Bob keeps the default, never.
    await call(`/api/batches/${old}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE);
    await uploadFile(old, plainJpeg(), "retention-old-1", "A.JPG", ALICE);
    await uploadFile(fresh, otherJpeg(), "retention-fresh-1", "B.JPG", ALICE);
    await uploadFile(bobsOld, jpegWithLocation(), "retention-bob-1", "C.JPG", BOB);
    const grant = await newGrant(old, {}, ALICE);
    await backdate(old, 8);
    await backdate(fresh, 6);
    await backdate(bobsOld, 400);

    // Run the real cron handler.
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);

    expect((await call(`/api/batches/${old}`, {}, ALICE)).status).toBe(404);
    expect((await call(`/api/batches/${old}`, {}, BOB)).status).toBe(404);
    expect((await call(agentPath(grant.manifestUrl))).status).toBe(404);
    for (const table of ["images", "grants", "batch_members"]) {
      expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE batch_id = ?`).bind(old).first("n")).toBe(0);
    }
    expect((await env.PHOTOS.list({ prefix: `originals/${old}/` })).objects).toHaveLength(0);
    expect((await call(`/api/batches/${fresh}`, {}, ALICE)).status).toBe(200);
    expect((await call(`/api/batches/${bobsOld}`, {}, BOB)).status).toBe(200);
    expect((await env.PHOTOS.list({ prefix: `originals/${fresh}/` })).objects).toHaveLength(1);

    // Turning retention off stops deletion.
    await setRetention(null);
    await backdate(fresh, 50);
    expect(await deleteExpiredBatches(env)).not.toContain(fresh);
  });

  it("counts from the batch's last activity by the owner, a shared person or an agent, not from viewing", async () => {
    const DANA = "dana@fdp.io";
    expect((await setRetention(30, DANA)).status).toBe(200);
    const batchId = await newBatch("Active", DANA);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, DANA);
    const grant = await newGrant(batchId, { allowMarkProcessed: true }, DANA);
    const agentBase = agentPath(grant.manifestUrl).replace("/manifest.json", "");
    const p1 = (await uploadFile(batchId, plainJpeg(), "activity-p1", "P1.JPG", DANA)).image.id;
    const p2 = (await uploadFile(batchId, otherJpeg(), "activity-p2", "P2.JPG", BOB)).image.id;
    const deletesAt = async () => Date.parse((await batchView(batchId, BOB)).deletesAt);

    // Idle for 40 days: due 10 days ago. Viewing, sharing and new agent links don't change that.
    await backdate(batchId, 40);
    const idle = await deletesAt();
    expect(idle).toBeLessThan(Date.now() - 9 * DAY);
    await batchView(batchId, DANA);
    await call(agentPath(grant.manifestUrl));
    await call(`${agentBase}/images/${p1}.jpg`);
    await call(`/api/images/${p1}/preview`, {}, BOB);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: "carol@fdp.io" }) }, DANA);
    await newGrant(batchId, {}, DANA);
    expect(await deletesAt()).toBe(idle);
    expect((await json(await call("/api/batches", {}, DANA))).body.batches.find((b: any) => b.id === batchId).deletesAt).toBe(new Date(idle).toISOString());

    const activities: [string, () => Promise<unknown>][] = [
      ["upload by a shared person", () => uploadFile(batchId, jpegWithLocation(), "activity-p3", "P3.JPG", BOB)],
      ["title edit", () => call(`/api/batches/${batchId}`, { method: "PATCH", body: JSON.stringify({ title: "Renamed" }) }, BOB)],
      ["notes edit", () => call(`/api/batches/${batchId}`, { method: "PATCH", body: JSON.stringify({ notes: "Shelf 2" }) }, DANA)],
      ["mark by the owner", () => call(`/api/images/${p1}/processed`, { method: "PUT" }, DANA)],
      ["unmark by a shared person", () => call(`/api/images/${p1}/processed`, { method: "DELETE" }, BOB)],
      ["mark by an agent link", () => call(`${agentBase}/images/${p2}/processed`, { method: "PUT" })],
      ["delete", () => call(`/api/images/${p1}`, { method: "DELETE" }, BOB)],
      ["restore", () => call(`/api/images/${p1}/restore`, { method: "POST" }, DANA)],
    ];
    for (const [name, act] of activities) {
      await backdate(batchId, 40);
      const before = Date.now();
      await act();
      expect(await deletesAt(), name).toBeGreaterThanOrEqual(before + 30 * DAY);
      expect(await deleteExpiredBatches(env), name).not.toContain(batchId);
    }

    await backdate(batchId, 31);
    expect(await deleteExpiredBatches(env)).toContain(batchId);
    expect((await call(`/api/batches/${batchId}`, {}, DANA)).status).toBe(404);
  });
});

describe("trash", () => {
  const ALICE = "alice@fdp.io";
  const BOB = "bob@fdp.io";

  async function setup() {
    const batchId = await newBatch("Trash", ALICE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, ALICE);
    const a = (await uploadFile(batchId, plainJpeg(), "trash-client-a", "A.JPG", ALICE)).image.id as string;
    const b = (await uploadFile(batchId, otherJpeg(), "trash-client-b", "B.JPG", ALICE)).image.id as string;
    const c = (await uploadFile(batchId, jpegWithLocation(), "trash-client-c", "C.JPG", ALICE)).image.id as string;
    const grant = await newGrant(batchId, { allowMarkProcessed: true }, ALICE);
    return { batchId, a, b, c, grant, base: agentPath(grant.manifestUrl).replace("/manifest.json", "") };
  }
  const del = (id: string, user: string) => call(`/api/images/${id}`, { method: "DELETE" }, user);
  const restore = (id: string, user: string) => call(`/api/images/${id}/restore`, { method: "POST" }, user);
  const markAs = (id: string, user: string) => call(`/api/images/${id}/processed`, { method: "PUT" }, user);
  const manifestIds = async (manifestUrl: string) => (await json(await call(agentPath(manifestUrl)))).body.images.map((i: any) => i.id);
  const row = (id: string) => env.DB.prepare("SELECT deleted_at, original_key, derivative_key FROM images WHERE id = ?").bind(id).first<any>();

  it("hides deleted photos from agents until the owner or a shared person restores them", async () => {
    const { a, b, c, grant, base } = await setup();
    expect((await json(await del(c, BOB))).body).toEqual({ trashed: c });
    expect(await manifestIds(grant.manifestUrl)).toEqual([a, b]);
    // The agent learns the photo was removed, not that its URL is wrong.
    for (const res of [await call(`${base}/images/${c}.jpg`), await call(`${base}/images/${c}/processed`, { method: "PUT" })]) {
      expect(await json(res)).toMatchObject({ status: 410, body: { error: "photo_removed" } });
    }
    expect((await markAs(c, ALICE)).status).toBe(409);
    // People on the batch can still look at it to decide whether to restore it.
    expect((await call(`/api/images/${c}/preview`, {}, ALICE)).status).toBe(200);

    expect((await restore(c, "carol@fdp.io")).status).toBe(404);
    expect((await json(await restore(c, ALICE))).body.image.trashed).toBeNull();
    expect(await manifestIds(grant.manifestUrl)).toEqual([a, b, c]);
    expect((await restore(c, ALICE)).status).toBe(404);

    await del(c, ALICE);
    expect((await restore(c, BOB)).status).toBe(200);
    expect(await manifestIds(grant.manifestUrl)).toEqual([a, b, c]);
  });

  it("permanently deletes trashed photos and their files once every remaining photo is processed", async () => {
    const { batchId, a, b, c, grant, base } = await setup();
    // Generate the shared JPEG and the thumbnail so every stored file exists.
    expect((await call(`/api/images/${c}/thumbnail`, {}, ALICE)).status).toBe(200);
    const trashed = await row(c);
    const thumbnailKey = `thumbnails/${batchId}/${c}.jpg`;
    expect(await env.PHOTOS.head(trashed.derivative_key)).not.toBeNull();
    expect(await env.PHOTOS.head(thumbnailKey)).not.toBeNull();
    await del(c, BOB);

    await markAs(a, ALICE);
    expect((await row(c)).deleted_at).not.toBeNull(); // B is not processed yet.
    expect(await env.PHOTOS.head(trashed.original_key)).not.toBeNull();

    // The agent finishing the last photo completes the batch.
    expect((await call(`${base}/images/${b}/processed`, { method: "PUT" })).status).toBe(200);
    expect(await row(c)).toBeNull();
    expect(await env.PHOTOS.head(trashed.original_key)).toBeNull();
    expect(await env.PHOTOS.head(trashed.derivative_key)).toBeNull();
    expect(await env.PHOTOS.head(thumbnailKey)).toBeNull();
    expect((await restore(c, ALICE)).status).toBe(404);
    // Live photos are untouched, and unmarking later does not bring anything back.
    expect(await manifestIds(grant.manifestUrl)).toEqual([a, b]);
    expect(await env.PHOTOS.head((await row(a)).original_key)).not.toBeNull();
    await call(`/api/images/${a}/processed`, { method: "DELETE" }, ALICE);
    expect(await row(c)).toBeNull();
  });

  it("deleting the last unprocessed photo empties the trash, restoring an unprocessed one keeps it", async () => {
    const { a, b, c } = await setup();
    await markAs(a, ALICE);
    await markAs(b, ALICE);
    await del(a, ALICE);
    expect((await row(a)).deleted_at).not.toBeNull(); // C is unprocessed.
    await del(c, BOB); // Now every remaining photo (B) is processed.
    expect(await row(a)).toBeNull();
    expect(await row(c)).toBeNull();
    expect((await row(b)).deleted_at).toBeNull();
  });

  it("keeps the trash while an upload is incomplete or no photo remains", async () => {
    const { batchId, a, b, c } = await setup();
    await markAs(a, ALICE);
    await markAs(b, ALICE);
    const bytes = new TextEncoder().encode("still uploading");
    const pending = (
      await json(
        await call(
          `/api/batches/${batchId}/uploads`,
          { method: "POST", body: JSON.stringify({ clientId: "trash-pending-1", filename: "P.JPG", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }) },
          BOB,
        ),
      )
    ).body.image.id;
    await del(c, ALICE);
    expect((await row(c)).deleted_at).not.toBeNull(); // The pending upload is not processed.
    await del(pending, BOB); // Discarding it leaves only processed photos.
    expect(await row(c)).toBeNull();

    // A batch whose only photo is processed and then deleted keeps it in the trash.
    const lone = await newBatch("Lone", ALICE);
    const x = (await uploadFile(lone, plainJpeg(), "trash-lone-1", "X.JPG", ALICE)).image.id;
    await markAs(x, ALICE);
    await del(x, ALICE);
    expect((await row(x)).deleted_at).not.toBeNull();
    expect((await json(await restore(x, ALICE))).status).toBe(200);
  });

  it("permanently deletes a photo 14 days after it was trashed, even if the batch is not processed", async () => {
    const DAY = 24 * 3600_000;
    const { batchId, a, b, c, grant } = await setup();
    expect((await call(`/api/images/${c}/thumbnail`, {}, ALICE)).status).toBe(200);
    const files = await row(c);
    await del(c, BOB);
    await del(b, ALICE);
    // Each trashed photo shows its expiry, to the owner and to shared people.
    const view = (await json(await call(`/api/batches/${batchId}`, {}, BOB))).body.images.find((i: any) => i.id === c);
    expect(view.trashed.expiresAt).toBe(new Date(Date.parse(view.trashed.at) + 14 * DAY).toISOString());

    const trashedAt = (id: string, msAgo: number) =>
      env.DB.prepare("UPDATE images SET deleted_at = ? WHERE id = ?").bind(new Date(Date.now() - msAgo).toISOString(), id).run();
    await trashedAt(c, 14 * DAY + 60_000);
    await trashedAt(b, 14 * DAY - 3600_000);
    // A is unprocessed, so the batch is not done; expiry applies anyway, from the hourly job.
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await row(c)).toBeNull();
    expect(await env.PHOTOS.head(files.original_key)).toBeNull();
    expect(await env.PHOTOS.head(files.derivative_key)).toBeNull();
    expect(await env.PHOTOS.head(`thumbnails/${batchId}/${c}.jpg`)).toBeNull();
    expect((await restore(c, ALICE)).status).toBe(404);
    expect((await row(b)).deleted_at).not.toBeNull(); // An hour short of 14 days.
    expect((await row(a)).deleted_at).toBeNull();
    expect(await manifestIds(grant.manifestUrl)).toEqual([a]);

    // Exactly 14 days counts; restoring stops the clock.
    const at = (await row(b)).deleted_at as string;
    expect(await purgeExpiredTrash(env, new Date(Date.parse(at) + 14 * DAY - 1).toISOString())).not.toContain(b);
    await restore(b, BOB);
    expect(await purgeExpiredTrash(env, new Date(Date.parse(at) + 100 * DAY).toISOString())).not.toContain(b);
    await del(b, BOB);
    const again = (await row(b)).deleted_at as string;
    expect(await purgeExpiredTrash(env, new Date(Date.parse(again) + 14 * DAY).toISOString())).toContain(b);
    expect(await env.PHOTOS.head((await row(a)).original_key)).not.toBeNull();
  });

  it("an incomplete upload older than 24 hours shows as failed and no longer keeps the trash", async () => {
    const { batchId, a, b, c } = await setup();
    const register = async (bytes: Uint8Array, clientId: string) =>
      (
        await json(
          await call(
            `/api/batches/${batchId}/uploads`,
            { method: "POST", body: JSON.stringify({ clientId, filename: "P.JPG", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }) },
            BOB,
          ),
        )
      ).body.image.id as string;
    const bytes = new Uint8Array([...plainJpeg(), 1, 2, 3]);
    const pending = await register(bytes, "stale-pending-1");
    const registeredAgo = (ms: number) =>
      env.DB.prepare("UPDATE images SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - ms).toISOString(), pending).run();
    const tile = async () => (await json(await call(`/api/batches/${batchId}`, {}, ALICE))).body.images.find((i: any) => i.id === pending);
    const listed = async () => (await json(await call("/api/batches", {}, ALICE))).body.batches.find((x: any) => x.id === batchId);

    await del(c, ALICE);
    await markAs(a, ALICE);
    await markAs(b, BOB);
    await registeredAgo(24 * 3600_000 - 60_000);
    expect((await tile()).uploadFailed).toBe(false);
    expect(await listed()).toMatchObject({ pendingCount: 1, failedCount: 0 });
    const ctx1 = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx1);
    await waitOnExecutionContext(ctx1);
    expect((await row(c)).deleted_at).not.toBeNull(); // Still within 24 hours: it keeps the trash.

    await registeredAgo(24 * 3600_000 + 60_000);
    expect((await tile()).uploadFailed).toBe(true);
    expect(await listed()).toMatchObject({ pendingCount: 0, failedCount: 1 });
    const files = await row(c);
    const ctx2 = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx2);
    await waitOnExecutionContext(ctx2);
    expect(await row(c)).toBeNull();
    expect(await env.PHOTOS.head(files.original_key)).toBeNull();
    // The failed tile stays and can still be finished by selecting the photo again.
    const again = await uploadFile(batchId, bytes, "stale-pending-1", "P.JPG", BOB);
    expect(again.image.id).toBe(pending);
    expect(await tile()).toMatchObject({ status: "uploaded", uploadFailed: false });

    // A stale upload also stops blocking the immediate purge after a mark.
    const other = new Uint8Array([...otherJpeg(), 9]);
    const stale = await register(other, "stale-pending-2");
    await env.DB.prepare("UPDATE images SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - 25 * 3600_000).toISOString(), stale).run();
    await del(a, ALICE);
    expect((await row(a)).deleted_at).not.toBeNull(); // The finished upload is unprocessed.
    await markAs(pending, ALICE);
    expect(await row(a)).toBeNull();
    // It can be discarded like any incomplete upload.
    expect((await json(await del(stale, BOB))).body).toEqual({ deleted: stale });

    // A batch whose only remaining photo is a failed upload keeps its trash, like an empty one.
    const lone = await newBatch("Lone stale", ALICE);
    const x = (await uploadFile(lone, plainJpeg(), "stale-lone-x", "X.JPG", ALICE)).image.id;
    await markAs(x, ALICE);
    const y = (
      await json(
        await call(
          `/api/batches/${lone}/uploads`,
          { method: "POST", body: JSON.stringify({ clientId: "stale-lone-y", filename: "Y.JPG", contentType: "image/jpeg", bytes: other.length, sha256: await sha256(other) }) },
          ALICE,
        ),
      )
    ).body.image.id;
    await env.DB.prepare("UPDATE images SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - 25 * 3600_000).toISOString(), y).run();
    await del(x, ALICE);
    const ctx3 = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx3);
    await waitOnExecutionContext(ctx3);
    expect((await row(x)).deleted_at).not.toBeNull();
  });

  it("takes a photo out of the trash when it is selected again", async () => {
    const { batchId, c, grant } = await setup();
    await del(c, BOB);
    const again = await uploadFile(batchId, jpegWithLocation(), "trash-again-1", "C copy.JPG", BOB);
    expect(again).toMatchObject({ duplicate: true, upload: null, image: { id: c, trashed: null } });
    expect(await manifestIds(grant.manifestUrl)).toContain(c);
  });
});

describe("empty batches", () => {
  const EVE = "eve@fdp.io";
  const BOB = "bob@fdp.io";
  const DAY = 24 * 3600_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const view = async (id: string, user = EVE) => (await json(await call(`/api/batches/${id}`, {}, user))).body.batch;
  const runCron = async () => {
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
  };
  const created = (id: string, at: string) => env.DB.prepare("UPDATE batches SET created_at = ? WHERE id = ?").bind(at, id).run();
  const uploaded = (id: string, at: string) => env.DB.prepare("UPDATE images SET uploaded_at = ? WHERE id = ?").bind(at, id).run();
  const trash = (id: string) => call(`/api/images/${id}`, { method: "DELETE" }, EVE);
  const trashedAt = (id: string, at: string) => env.DB.prepare("UPDATE images SET deleted_at = ? WHERE id = ?").bind(at, id).run();

  it("shows when an empty batch is cleared: 14 days after its last photo moved to Trash, or its creation", async () => {
    const batchId = await newBatch("Empty", EVE);
    await call(`/api/batches/${batchId}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, EVE);
    const fresh = await view(batchId);
    expect(fresh.clearsAt).toBe(new Date(Date.parse(fresh.createdAt) + 14 * DAY).toISOString());
    expect((await view(batchId, BOB)).clearsAt).toBe(fresh.clearsAt);
    const list = (await json(await call("/api/batches", {}, EVE))).body.batches;
    expect(list.find((b: any) => b.id === batchId).clearsAt).toBe(fresh.clearsAt);

    const a = (await uploadFile(batchId, plainJpeg(), "empty-a-1", "A.JPG", EVE)).image.id;
    const b = (await uploadFile(batchId, otherJpeg(), "empty-b-1", "B.JPG", BOB)).image.id;
    expect((await view(batchId)).clearsAt).toBeNull();
    await uploaded(a, ago(30));
    await uploaded(b, ago(20));
    await trash(a);
    await trashedAt(a, ago(2));
    expect((await view(batchId)).clearsAt).toBeNull(); // B is still outside the trash.
    await trash(b);
    // Counted from when the last photo (B) moved to Trash, not its upload, creation or A's trashing.
    const { deleted_at } = (await env.DB.prepare("SELECT deleted_at FROM images WHERE id = ?").bind(b).first<{ deleted_at: string }>())!;
    expect((await view(batchId)).clearsAt).toBe(new Date(Date.parse(deleted_at) + 14 * DAY).toISOString());
    // Photos can still be added to an emptied batch, which keeps it.
    await uploadFile(batchId, jpegWithLocation(), "empty-c-1", "C.JPG", BOB);
    expect((await view(batchId)).clearsAt).toBeNull();
  });

  it("deletes batches that have been empty for 14 days, the way retention does", async () => {
    // Never had an upload, created 15 days ago.
    const never = await newBatch("Never used", EVE);
    await created(never, ago(15));
    const grant = await newGrant(never, {}, EVE);
    await call(`/api/batches/${never}/members`, { method: "POST", body: JSON.stringify({ email: BOB }) }, EVE);
    // Everything moved to Trash 15 days ago.
    const trashed = await newBatch("All trashed", EVE);
    await created(trashed, ago(16));
    const t = (await uploadFile(trashed, plainJpeg(), "empty-t-1", "T.JPG", EVE)).image.id;
    await trash(t);
    await uploaded(t, ago(16));
    await trashedAt(t, ago(15));
    // Uploaded long ago, but its last photo moved to Trash 13 days ago.
    const recent = await newBatch("Recently emptied", EVE);
    await created(recent, ago(40));
    const r = (await uploadFile(recent, otherJpeg(), "empty-r-1", "R.JPG", EVE)).image.id;
    await trash(r);
    await uploaded(r, ago(40));
    await trashedAt(r, ago(13));
    // Old, but still has a live photo or an incomplete upload.
    const live = await newBatch("Live", EVE);
    await created(live, ago(40));
    const l = (await uploadFile(live, jpegWithLocation(), "empty-l-1", "L.JPG", EVE)).image.id;
    await uploaded(l, ago(40));
    const pending = await newBatch("Pending", EVE);
    await created(pending, ago(40));
    const bytes = plainJpeg();
    await call(
      `/api/batches/${pending}/uploads`,
      { method: "POST", body: JSON.stringify({ clientId: "empty-p-1", filename: "P.JPG", contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }) },
      EVE,
    );
    const tKey = `originals/${trashed}/`;
    expect((await env.PHOTOS.list({ prefix: tKey })).objects).toHaveLength(1);

    // The owner has no retention setting; clearing applies anyway.
    expect((await json(await call("/api/settings", {}, EVE))).body.retentionDays).toBeNull();
    await runCron();

    for (const id of [never, trashed]) {
      expect((await call(`/api/batches/${id}`, {}, EVE)).status).toBe(404);
      for (const table of ["images", "grants", "batch_members"]) {
        expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE batch_id = ?`).bind(id).first("n")).toBe(0);
      }
    }
    expect((await call(`/api/batches/${never}`, {}, BOB)).status).toBe(404);
    expect((await call(agentPath(grant.manifestUrl))).status).toBe(404);
    expect((await env.PHOTOS.list({ prefix: tKey })).objects).toHaveLength(0);
    for (const id of [recent, live, pending]) expect((await call(`/api/batches/${id}`, {}, EVE)).status).toBe(200);

    // The boundary is exactly 14 days after the last photo moved to Trash.
    const at = (await env.DB.prepare("SELECT deleted_at FROM images WHERE id = ?").bind(r).first<{ deleted_at: string }>())!.deleted_at;
    expect(await clearEmptyBatches(env, new Date(Date.parse(at) + 14 * DAY - 1).toISOString())).not.toContain(recent);
    expect(await clearEmptyBatches(env, new Date(Date.parse(at) + 14 * DAY).toISOString())).toContain(recent);
  });
});

describe("stripJpegMetadata", () => {
  it("removes EXIF, XMP and comments but keeps image data", () => {
    const stripped = stripJpegMetadata(jpegWithLocation());
    expect(stripped).toEqual(plainJpeg());
    expect(() => stripJpegMetadata(new Uint8Array([0x89, 0x50]))).toThrow();
  });
});
