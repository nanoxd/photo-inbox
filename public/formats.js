// @ts-check
// Shared by the upload queue and Worker, including for files restored from IndexedDB.
/** @type {Record<string, string>} */
const extensions = {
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
const allowed = new Set(Object.values(extensions));

/**
 * @param {string} contentType
 * @param {string} filename
 */
export function normalizeContentType(contentType, filename) {
  const type = contentType.trim().toLowerCase();
  if (allowed.has(type)) return type;
  if (type === "image/jpg") return "image/jpeg";
  // Some browsers provide no useful type for HEIC files.
  if (type && type !== "application/octet-stream") return null;
  const ext = filename.trim().split(".").pop()?.toLowerCase() ?? "";
  return Object.hasOwn(extensions, ext) ? extensions[ext] : null;
}
