/**
 * The upload rows to show, in the order the files were chosen: every unfinished file and the last
 * three finished ones. Keeping the order means a file finishing never moves the rows around it.
 */
export function uploadRows(files) {
  const recent = new Set(files.filter((f) => f.state === "done").slice(-3));
  return files.filter((f) => f.state !== "done" || recent.has(f));
}
