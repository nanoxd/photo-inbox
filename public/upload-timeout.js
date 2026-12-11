// XHR's timeout caps the entire request, including slow uploads that are still progressing.
export function watchUpload(xhr) {
  let timer;
  let loaded = 0;
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(() => xhr.abort(), 60_000);
  }
  xhr.upload.addEventListener("progress", (event) => {
    if (event.loaded <= loaded) return;
    loaded = event.loaded;
    arm();
  });
  xhr.addEventListener("loadend", () => clearTimeout(timer));
  arm();
}
