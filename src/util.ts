export type AppEnv = Env & {
  /** Local development only: owner email used when the request targets localhost. */
  DEV_OWNER_EMAIL?: string;
};

export const nowIso = () => new Date().toISOString();

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** 256-bit random bearer token, URL safe. Only its SHA-256 is stored. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return "pi_" + b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Content-Disposition for a photo download, named `<filename stem>-<image id><ext>`.
 * The image id keeps names unique within a batch, where filenames repeat
 * (IMG_0001.HEIC and IMG_0001.JPG both make IMG_0001.jpg). filename* carries
 * the name in UTF-8; filename is an ASCII fallback for older clients.
 * ext defaults to the filename's own extension.
 */
export function downloadDisposition(type: "inline" | "attachment", filename: string, imageId: string, ext = filename.match(/\.[^.]*$/)?.[0] ?? "") {
  const name = `${filename.replace(/\.[^.]*$/, "") || "photo"}-${imageId}${ext}`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${name.replace(/[^\w.-]/g, "_")}"; filename*=UTF-8''${encoded}`;
}

export function isLocalHost(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

/** Content types the Images binding can decode, mapped from common file extensions. */
const EXTENSION_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
};
export const ALLOWED_TYPES = new Set(Object.values(EXTENSION_TYPES));
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** Some browsers report an empty type for HEIC files; fall back to the extension. */
export function normalizeContentType(contentType: string, filename: string): string | null {
  const type = contentType.trim().toLowerCase();
  if (ALLOWED_TYPES.has(type)) return type;
  if (type === "image/jpg") return "image/jpeg";
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if ((type === "" || type === "application/octet-stream") && EXTENSION_TYPES[ext]) return EXTENSION_TYPES[ext];
  return null;
}
