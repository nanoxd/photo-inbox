import { env, exports } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripJpegMetadata } from "../src/derivative";
import { containsText, jpegWithLocation, plainJpeg, sha256 } from "./fixtures";

const LOCAL = "http://localhost";
const REMOTE = "https://photos.example.com";

async function call(path: string, init: RequestInit = {}, origin = LOCAL) {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string") headers.set("Content-Type", "application/json");
  return exports.default.fetch(new Request(origin + path, { ...init, headers }));
}
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });

async function newBatch(title = "Shelf") {
  return (await json(await call("/api/batches", { method: "POST", body: JSON.stringify({ title }) }))).body.batch.id as string;
}

/** Registers, "uploads" (writes the bytes R2 would receive from the presigned PUT), and completes a file. */
async function uploadFile(batchId: string, bytes: Uint8Array, clientId = crypto.randomUUID().replaceAll("-", ""), name = "IMG_0001.JPG") {
  const reg = await json(
    await call(`/api/batches/${batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({ clientId, filename: name, contentType: "image/jpeg", bytes: bytes.length, sha256: await sha256(bytes) }),
    }),
  );
  expect(reg.status).toBe(200);
  if (reg.body.upload) {
    const row = await env.DB.prepare("SELECT original_key FROM images WHERE id = ?").bind(reg.body.image.id).first<{ original_key: string }>();
    await env.PHOTOS.put(row!.original_key, bytes);
    const done = await json(await call(`/api/images/${reg.body.image.id}/complete`, { method: "POST" }));
    expect(done.status).toBe(200);
  }
  return reg.body;
}

async function newGrant(batchId: string, extra: object = {}) {
  return (await json(await call(`/api/batches/${batchId}/grants`, { method: "POST", body: JSON.stringify(extra) }))).body;
}
const agentPath = (manifestUrl: string) => new URL(manifestUrl).pathname;

afterEach(() => vi.restoreAllMocks());

describe("owner authorization", () => {
  it("rejects API and UI requests without an Access token on a real hostname", async () => {
    expect((await call("/api/batches", {}, REMOTE)).status).toBe(401);
    expect((await call("/", {}, REMOTE)).status).toBe(401);
    expect((await call("/app.js", {}, REMOTE)).status).toBe(401);
  });

  it("rejects a forged Access token and accepts one signed by the team key with the right audience", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://test-team.cloudflareaccess.com/cdn-cgi/access/certs") return Response.json({ keys: [jwk] });
      return realFetch(input, init);
    });
    const sign = (aud: string, key = privateKey) =>
      new SignJWT({ email: "owner@example.com" })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer("https://test-team.cloudflareaccess.com")
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(key);

    const other = await generateKeyPair("RS256");
    const forged = await call("/api/me", { headers: { "cf-access-jwt-assertion": await sign("test-aud", other.privateKey) } }, REMOTE);
    expect(forged.status).toBe(401);
    const wrongAud = await call("/api/me", { headers: { "cf-access-jwt-assertion": await sign("other-app") } }, REMOTE);
    expect(wrongAud.status).toBe(401);
    const ok = await json(await call("/api/me", { headers: { "cf-access-jwt-assertion": await sign("test-aud") } }, REMOTE));
    expect(ok).toEqual({ status: 200, body: { email: "owner@example.com" } });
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
    const bad = await call(`/api/batches/${batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({ clientId: "client-svg1", filename: "x.svg", contentType: "image/svg+xml", bytes: 10, sha256: "a".repeat(64) }),
    });
    expect(bad.status).toBe(415);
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
    expect((await json(await call(agentPath(g2.manifestUrl)))).body.error).toBe("link_expired");

    const g3 = await newGrant(batchId);
    expect((await call(`/api/batches/${batchId}`, { method: "DELETE" })).status).toBe(200);
    expect((await call(agentPath(g3.manifestUrl))).status).toBe(404);
    expect((await env.PHOTOS.list({ prefix: `originals/${batchId}/` })).objects).toHaveLength(0);
  });

  it("rejects malformed and unknown tokens", async () => {
    expect((await call("/a/nope/manifest.json")).status).toBe(404);
    expect((await call(`/a/pi_${"A".repeat(43)}/manifest.json`)).status).toBe(404);
  });
});

describe("stripJpegMetadata", () => {
  it("removes EXIF, XMP and comments but keeps image data", () => {
    const stripped = stripJpegMetadata(jpegWithLocation());
    expect(stripped).toEqual(plainJpeg());
    expect(() => stripJpegMetadata(new Uint8Array([0x89, 0x50]))).toThrow();
  });
});
