import { AwsClient } from "aws4fetch";
import { type AppEnv, isLocalHost } from "./util";

export const originalKey = (batchId: string, imageId: string) => `originals/${batchId}/${imageId}`;
export const derivativeKey = (batchId: string, imageId: string) => `derivatives/${batchId}/${imageId}.jpg`;
export const thumbnailKey = (batchId: string, imageId: string) => `thumbnails/${batchId}/${imageId}.jpg`;

export const UPLOAD_URL_TTL_SECONDS = 15 * 60;

export type UploadTarget = { url: string; method: "PUT"; headers: Record<string, string>; expiresAt: string };

/**
 * A presigned S3 PUT for one object key in the private bucket. Content-Type is
 * signed, so the browser cannot upload a different type to the key. The Worker
 * checks size and SHA-256 afterwards, before the image counts as uploaded.
 */
export async function uploadTarget(env: AppEnv, requestUrl: URL, key: string, imageId: string, contentType: string): Promise<UploadTarget> {
  const expiresAt = new Date(Date.now() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString();
  const headers = { "Content-Type": contentType };

  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_ACCOUNT_ID) {
    // Local development without R2 credentials: upload through the Worker instead.
    if (env.DEV_OWNER_EMAIL && isLocalHost(requestUrl)) {
      return { url: new URL(`/api/dev-upload/${imageId}`, requestUrl).toString(), method: "PUT", headers, expiresAt };
    }
    throw new Error("R2 S3 credentials are not configured");
  }

  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${key}`);
  url.searchParams.set("X-Amz-Expires", String(UPLOAD_URL_TTL_SECONDS));
  const signed = await client.sign(new Request(url, { method: "PUT", headers }), {
    aws: { signQuery: true, allHeaders: true },
  });
  return { url: signed.url, method: "PUT", headers, expiresAt };
}

/** SHA-256 of an R2 object, computed by streaming it through the Worker. */
export async function objectSha256(env: AppEnv, key: string): Promise<string | null> {
  const object = await env.PHOTOS.get(key);
  if (!object) return null;
  const digest = new crypto.DigestStream("SHA-256");
  await object.body.pipeTo(digest);
  return [...new Uint8Array(await digest.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function deletePrefix(env: AppEnv, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.PHOTOS.list({ prefix, cursor });
    if (page.objects.length) await env.PHOTOS.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
