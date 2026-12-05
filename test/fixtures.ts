// 64x48 gradient JPEG generated with ImageMagick, no metadata. Synthetic; not a real photo.
const BASE = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAwAEADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAQH/8QAFRABAQAAAAAAAAAAAAAAAAAAABP/xAAXAQEBAQEAAAAAAAAAAAAAAAAABwYF/8QAFhEAAwAAAAAAAAAAAAAAAAAAABVh/9oADAMBAAIRAxEAPwDNaFElCjmrIXdhSuhRJQoLIGFK6FElCgsgYUroUSUKCyBhSWhRJQooSyGFYUroUSUKCyBhSuhRJQoLIGFK6FElCgsgYUkoUS0KKGshhWFKqFEtCgsgYUqoUS0KCyBhSqhRLQoLIGFP/9k=";

// 800x32 flat gray JPEG generated with ImageMagick, no metadata: wider than the 640px thumbnail.
const WIDE = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDACgcHiMeGSgjISMtKygwPGRBPDc3PHtYXUlkkYCZlo+AjIqgtObDoKrarYqMyP/L2u71////m8H////6/+b9//j/2wBDASstLTw1PHZBQXb4pYyl+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj/wAARCAAgAyADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAL/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCgKSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9k=";
export const wideJpeg = () => Uint8Array.from(atob(WIDE), (c) => c.charCodeAt(0));

export const plainJpeg = () => Uint8Array.from(atob(BASE), (c) => c.charCodeAt(0));

/** The same JPEG with an APP1 Exif segment and an XMP segment carrying a fake GPS marker. */
export function jpegWithLocation(): Uint8Array {
  const base = plainJpeg();
  const segment = (marker: number, payload: string) => {
    const body = new TextEncoder().encode(payload);
    const len = body.length + 2;
    return Uint8Array.from([0xff, marker, len >> 8, len & 0xff, ...body]);
  };
  const exif = segment(0xe1, "Exif\0\0MM\0*GPSLatitude=41.8781N;GPSLongitude=87.6298W");
  const xmp = segment(0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta exif:GPSLatitude='41.8781N'/>");
  const comment = segment(0xfe, "taken at 41.8781N 87.6298W");
  const out = new Uint8Array(base.length + exif.length + xmp.length + comment.length);
  out.set(base.subarray(0, 2), 0);
  let o = 2;
  for (const part of [exif, xmp, comment]) {
    out.set(part, o);
    o += part.length;
  }
  out.set(base.subarray(2), o);
  return out;
}

/** Another valid JPEG with different bytes (a different comment segment). */
export function otherJpeg(): Uint8Array {
  const base = plainJpeg();
  const body = new TextEncoder().encode("another photo");
  const segment = Uint8Array.from([0xff, 0xfe, 0, body.length + 2, ...body]);
  const out = new Uint8Array(base.length + segment.length);
  out.set(base.subarray(0, 2), 0);
  out.set(segment, 2);
  out.set(base.subarray(2), 2 + segment.length);
  return out;
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const containsText = (bytes: Uint8Array, needle: string) => new TextDecoder("latin1").decode(bytes).includes(needle);
