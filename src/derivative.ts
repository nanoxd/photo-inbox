import { derivativeKey, objectSha256 } from "./storage";
import { type AppEnv, nowIso, toHex } from "./util";

/** Longest edge of the agent-facing JPEG. Large enough to read labels, small enough for model inputs. */
export const DERIVATIVE_MAX_EDGE = 2048;
/** The Images binding accepts at most 20 MB of input. */
export const IMAGES_INPUT_LIMIT = 20 * 1024 * 1024;

type ImageRow = { id: string; batch_id: string; bytes: number; original_key: string; derivative_key: string | null; derivative_sha256: string | null };

/**
 * Builds the shared JPEG derivative for an uploaded original (JPEG, PNG, HEIC,
 * WebP, ...): applies EXIF orientation, scales the longest edge down to 2048px,
 * re-encodes as JPEG, and removes every EXIF/XMP/IPTC segment so GPS location
 * never leaves the private originals. Stores it in R2 and records it in D1.
 */
export async function ensureDerivative(env: AppEnv, image: ImageRow): Promise<{ key: string } | { error: string }> {
  if (image.derivative_key && (await env.PHOTOS.head(image.derivative_key))) {
    // JPEGs made before checksums were recorded get theirs the next time they are served.
    if (!image.derivative_sha256) {
      const sha256 = await objectSha256(env, image.derivative_key);
      if (sha256)
        await env.DB.prepare("UPDATE images SET derivative_sha256 = ? WHERE id = ? AND derivative_key = ? AND derivative_sha256 IS NULL")
          .bind(sha256, image.id, image.derivative_key)
          .run();
    }
    return { key: image.derivative_key };
  }

  const fail = async (error: string) => {
    await env.DB.prepare("UPDATE images SET derivative_error = ? WHERE id = ?").bind(error, image.id).run();
    return { error };
  };
  if (image.bytes > IMAGES_INPUT_LIMIT) return fail("original_too_large_for_conversion");

  const original = await env.PHOTOS.get(image.original_key);
  if (!original) return fail("original_missing");

  let jpeg: Uint8Array;
  try {
    const result = await env.IMAGES.input(original.body)
      .transform({ width: DERIVATIVE_MAX_EDGE, height: DERIVATIVE_MAX_EDGE, fit: "scale-down" })
      .output({ format: "image/jpeg", quality: 85 });
    jpeg = stripJpegMetadata(new Uint8Array(await new Response(result.image()).arrayBuffer()));
  } catch (err) {
    console.error("derivative conversion failed", image.id, err);
    return fail("conversion_failed");
  }

  const key = derivativeKey(image.batch_id, image.id);
  await env.PHOTOS.put(key, jpeg, { httpMetadata: { contentType: "image/jpeg" } });
  const sha256 = toHex(await crypto.subtle.digest("SHA-256", jpeg));
  await env.DB.prepare("UPDATE images SET derivative_key = ?, derivative_bytes = ?, derivative_sha256 = ?, derivative_error = NULL, derivative_at = ? WHERE id = ?")
    .bind(key, jpeg.byteLength, sha256, nowIso(), image.id)
    .run();
  return { key };
}

/**
 * Removes APP1 (EXIF, XMP), APP3-APP15 (IPTC/Photoshop and vendor data) and
 * comment segments from a baseline or progressive JPEG. Keeps APP0 (JFIF) and
 * APP2 (ICC color profile). Throws if the input is not a well-formed JPEG, so a
 * file that cannot be checked is never shared.
 */
export function stripJpegMetadata(input: Uint8Array): Uint8Array {
  if (input[0] !== 0xff || input[1] !== 0xd8) throw new Error("not a JPEG");
  const out: Uint8Array[] = [input.subarray(0, 2)];
  let i = 2;
  while (i < input.length) {
    if (input[i] !== 0xff) throw new Error("malformed JPEG segment");
    let marker = input[i + 1];
    // Skip fill bytes (0xFF padding before a marker).
    const start = i;
    while (marker === 0xff) {
      i++;
      marker = input[i + 1];
    }
    if (marker === 0xda) {
      // Start of scan: the rest is entropy-coded image data and trailing markers.
      out.push(input.subarray(i));
      break;
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(input.subarray(start, i + 2));
      i += 2;
      continue;
    }
    if (i + 3 >= input.length) throw new Error("truncated JPEG");
    const length = (input[i + 2] << 8) | input[i + 3];
    const end = i + 2 + length;
    if (length < 2 || end > input.length) throw new Error("truncated JPEG segment");
    const isMetadata = (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2) || marker === 0xfe;
    if (!isMetadata) out.push(input.subarray(i, end));
    i = end;
  }
  const total = out.reduce((n, part) => n + part.byteLength, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of out) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
