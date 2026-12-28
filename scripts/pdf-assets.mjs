// Serve PDF.js locally behind the same Access policy as the rest of the app.
import { cpSync, mkdirSync } from "node:fs";

mkdirSync("public/pdfjs", { recursive: true });
for (const path of ["LICENSE", "build/pdf.min.mjs", "build/pdf.worker.min.mjs", "cmaps", "standard_fonts", "wasm"]) {
  cpSync(`node_modules/pdfjs-dist/${path}`, `public/pdfjs/${path}`, { recursive: true });
}
