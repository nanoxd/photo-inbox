// Owner UI. Served only behind Cloudflare Access; every /api call is also checked by the Worker.
const $ = (sel) => document.querySelector(sel);
const CONCURRENCY = 3;
const MAX_ATTEMPTS = 4;

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    credentials: "same-origin",
    headers: options.body ? { "Content-Type": "application/json", ...options.headers } : options.headers,
  });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) {
    const err = new Error(body?.error ?? `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const fmtBytes = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const fmtDate = (iso) => new Date(iso).toLocaleString();
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
};

// ---------- Routing ----------

let currentBatchId = null;
let currentRole = null;
let currentUser = null;

async function route() {
  const match = location.hash.match(/^#\/b\/(bat_[0-9a-f]+)$/);
  currentBatchId = match ? match[1] : null;
  $("#batches-view").hidden = !!currentBatchId;
  $("#batch-view").hidden = !currentBatchId;
  $("#new-link").hidden = true;
  if (currentBatchId) await loadBatch();
  else await loadBatches();
}

let ownedBatches = [];
async function loadBatches() {
  const [{ batches }, settings] = await Promise.all([api("/batches"), api("/settings")]);
  ownedBatches = batches.filter((b) => b.role === "owner");
  $("#retention").value = settings.retentionDays === null ? "" : String(settings.retentionDays);
  if ($("#retention").value !== (settings.retentionDays === null ? "" : String(settings.retentionDays))) {
    // A period set through the API that is not one of the presets.
    $("#retention").append(el("option", { value: String(settings.retentionDays), textContent: `${settings.retentionDays} days after last activity` }));
    $("#retention").value = String(settings.retentionDays);
  }
  $("#batch-list").replaceChildren(
    ...batches.map((b) =>
      el(
        "li",
        {},
        el("a", { href: `#/b/${b.id}`, textContent: b.title }),
        el("span", {
          className: "meta",
          textContent: [
            b.role === "owner" ? null : `shared by ${b.ownerEmail}`,
            b.deletesAt ? `deletes ${fmtDate(b.deletesAt)}` : null,
            b.clearsAt ? `empty, clears ${fmtDate(b.clearsAt)}` : null,
            `${b.uploadedCount} photos${b.pendingCount ? `, ${b.pendingCount} incomplete` : ""}${b.failedCount ? `, ${b.failedCount} failed` : ""}`,
            fmtDate(b.updatedAt),
          ]
            .filter(Boolean)
            .join(" · "),
        }),
      ),
    ),
  );
  if (!batches.length) $("#batch-list").append(el("li", { className: "meta", textContent: "No batches yet." }));
}

async function loadBatch() {
  const id = currentBatchId;
  const { batch, images, grants, members } = await api(`/batches/${id}`);
  if (id !== currentBatchId) return;
  currentRole = batch.role;
  const isOwner = batch.role === "owner";
  const readOnly = batch.role === "viewer";
  $(".pickers").hidden = readOnly;
  $("#batch-title").readOnly = readOnly;
  $("#batch-notes").readOnly = readOnly;
  $("#queue-summary").hidden = readOnly;
  $("#queue").hidden = readOnly;
  for (const node of document.querySelectorAll("[data-owner-only]")) node.hidden = !isOwner;
  $("#member-actions").hidden = isOwner;
  $("#deletes-at").hidden = !batch.deletesAt;
  $("#deletes-at").textContent = batch.deletesAt
    ? `This batch and all its photos will be permanently deleted on ${fmtDate(batch.deletesAt)}${isOwner ? " (your retention setting)." : ` (${batch.ownerEmail}'s retention setting).`}`
    : "";
  $("#clears-at").hidden = !batch.clearsAt;
  $("#clears-at").textContent = batch.clearsAt
    ? `This batch is empty. It will be deleted on ${fmtDate(batch.clearsAt)} unless a photo is added before then.`
    : "";
  $("#shared-by").hidden = isOwner;
  $("#shared-by").textContent = isOwner ? "" : `Shared with you by ${batch.ownerEmail} · ${readOnly ? "Can view" : "Can edit"}`;
  $("#batch-title").value = batch.title;
  $("#batch-notes").value = batch.notes;
  renderImages(images);
  if (isOwner) {
    renderGrants(grants);
    renderMembers(members);
  }
}

function renderImages(images) {
  const uploaded = images.filter((i) => i.status === "uploaded" && !i.trashed);
  const trashed = images.filter((i) => i.trashed);
  $("#trash-section").hidden = !trashed.length;
  $("#trash-count").textContent = `(${trashed.length})`;
  $("#trash").replaceChildren(
    ...trashed.map((img) =>
      el(
        "li",
        { className: "trashed" },
        el("img", { src: `/api/images/${img.id}/preview`, alt: img.filename, loading: "lazy" }),
        el(
          "div",
          { className: "caption" },
          el("span", { textContent: img.filename, title: `Deleted by ${img.trashed.by} at ${fmtDate(img.trashed.at)}` }),
          el("button", { type: "button", textContent: "Restore", onclick: () => restoreImage(img) }),
        ),
        el("div", {
          className: "caption meta",
          textContent: `Deletes ${new Date(img.trashed.expiresAt).toLocaleDateString()}`,
          title: `Permanently deleted ${fmtDate(img.trashed.expiresAt)}`,
        }),
      ),
    ),
  );
  const pending = images.filter((i) => i.status === "pending" && !queue.some((q) => q.imageId === i.id));
  $("#photo-count").textContent = `(${uploaded.length})`;
  const items = uploaded.map((img) =>
    el(
      "li",
      { className: img.processed ? "processed" : "" },
      el("img", { src: `/api/images/${img.id}/preview`, alt: img.filename, loading: "lazy" }),
      img.processed
        ? el("span", { className: "badge", textContent: "✓ Processed", title: `Marked by ${img.processed.by} at ${fmtDate(img.processed.at)}` })
        : null,
      el(
        "div",
        { className: "caption" },
        el("span", { textContent: `${img.position}. ${img.filename}`, title: `${img.filename} · ${fmtBytes(img.bytes)}` }),
        currentRole === "viewer" ? null : el("button", { type: "button", textContent: "Delete", onclick: () => deleteImage(img) }),
      ),
      el(
        "div",
        { className: "caption actions", hidden: currentRole === "viewer" },
        el("button", {
          type: "button",
          textContent: img.processed ? "Unmark" : "Mark processed",
          onclick: () => toggleProcessed(img),
        }),
        el("a", { href: `/api/images/${img.id}/original`, textContent: "Original", title: "Original file, keeps GPS location" }),
      ),
    ),
  );
  // Rows registered but never confirmed: the upload stopped (tab closed, app backgrounded, network lost).
  for (const img of pending) {
    items.push(
      el(
        "li",
        {},
        el("div", {
          className: img.uploadFailed ? "placeholder failed" : "placeholder",
          textContent: img.uploadFailed
            ? `Upload failed. Select ${img.filename} again to retry, or discard it.`
            : `Incomplete upload. Select ${img.filename} again to finish it.`,
        }),
        el(
          "div",
          { className: "caption" },
          el("span", { textContent: img.filename }),
          el("button", { type: "button", textContent: "Discard", onclick: () => deleteImage(img) }),
        ),
      ),
    );
  }
  $("#images").replaceChildren(...items);
}

function renderMembers(members) {
  $("#members").replaceChildren(
    ...members.map((m) =>
      el(
        "li",
        {},
        el("div", {}, el("strong", { textContent: m.email }), el("div", { className: "meta", textContent: `${m.role === "viewer" ? "Can view" : "Can edit"} · added ${fmtDate(m.addedAt)}` })),
        el("button", { type: "button", className: "danger", textContent: "Remove", onclick: () => removeMember(m.email) }),
      ),
    ),
  );
  if (!members.length) $("#members").append(el("li", { className: "meta", textContent: "Only you can see this batch." }));
}

async function removeMember(email) {
  if (!confirm(`Stop sharing this batch with ${email}?`)) return;
  await api(`/batches/${currentBatchId}/members/${encodeURIComponent(email)}`, { method: "DELETE" });
  await loadBatch();
}

function renderGrants(grants) {
  $("#grants").replaceChildren(
    ...grants.map((g) =>
      el(
        "li",
        {},
        el(
          "div",
          {},
          el("strong", { textContent: g.label || g.id }),
          el("div", {
            className: "meta",
            textContent: [
              g.revokedAt ? `Revoked ${fmtDate(g.revokedAt)}` : g.active ? `Expires ${fmtDate(g.expiresAt)}` : `Expired ${fmtDate(g.expiresAt)}`,
              g.includeOriginals ? "originals included" : "JPEGs only",
              g.canMarkProcessed ? "can mark processed" : "read-only",
              g.lastUsedAt ? `last used ${fmtDate(g.lastUsedAt)}` : "never used",
            ].join(" · "),
          }),
        ),
        g.active ? el("button", { type: "button", className: "danger", textContent: "Revoke", onclick: () => revokeGrant(g) }) : null,
      ),
    ),
  );
}

async function toggleProcessed(img) {
  await api(`/images/${img.id}/processed`, { method: img.processed ? "DELETE" : "PUT" });
  await loadBatch();
}

async function deleteImage(img) {
  const message =
    img.status === "pending"
      ? `Discard the incomplete upload of ${img.filename}?`
      : `Move ${img.filename} to the trash? You can restore it for 14 days, or until every remaining photo is processed.`;
  if (!confirm(message)) return;
  await api(`/images/${img.id}`, { method: "DELETE" });
  await loadBatch();
}

async function restoreImage(img) {
  await api(`/images/${img.id}/restore`, { method: "POST" });
  await loadBatch();
}

async function revokeGrant(g) {
  if (!confirm("Revoke this link? Agents using it lose access immediately.")) return;
  await api(`/grants/${g.id}`, { method: "DELETE" });
  await loadBatch();
}

// ---------- Upload queue ----------
// Each selected file gets a clientId once; every retry reuses it, so the server
// returns the same image row instead of creating a duplicate. A file only shows
// as done after the server has verified the object in R2.

/** @type {Array<{file: File, batchId: string, clientId: string, state: string, loaded: number, attempts: number, error?: string, imageId?: string, xhr?: XMLHttpRequest, node?: HTMLElement}>} */
const queue = [];
let active = 0;

function addFiles(files) {
  if (!currentBatchId) return;
  for (const file of files) {
    queue.push({ file, batchId: currentBatchId, clientId: crypto.randomUUID().replaceAll("-", ""), state: "queued", loaded: 0, attempts: 0 });
  }
  renderQueue();
  pump();
}

function pump() {
  while (active < CONCURRENCY) {
    const item = queue.find((q) => q.state === "queued");
    if (!item) break;
    active++;
    upload(item).finally(() => {
      active--;
      renderQueue();
      pump();
    });
  }
}

async function sha256Hex(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function upload(item) {
  item.attempts++;
  item.error = undefined;
  try {
    item.state = "hashing";
    renderQueue();
    item.sha256 ??= await sha256Hex(item.file);

    item.state = "uploading";
    item.loaded = 0;
    renderQueue();
    const { image, upload: target, duplicate } = await api(`/batches/${item.batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({
        clientId: item.clientId,
        filename: item.file.name,
        contentType: item.file.type,
        bytes: item.file.size,
        sha256: item.sha256,
      }),
    });
    item.imageId = image.id;
    item.duplicate = duplicate;
    if (target) {
      await put(item, target);
      item.state = "verifying";
      renderQueue();
      await api(`/images/${image.id}/complete`, { method: "POST" });
    }
    item.loaded = item.file.size;
    item.state = "done";
    if (item.batchId === currentBatchId) loadBatch().catch(() => {});
  } catch (err) {
    item.xhr = undefined;
    const permanent = err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409 && err.status !== 429;
    item.error = err.message;
    if (document.visibilityState === "hidden") {
      // The browser suspended or killed the request while the page was in the background.
      item.state = "interrupted";
    } else if (!permanent && item.attempts < MAX_ATTEMPTS) {
      item.state = "retrying";
      renderQueue();
      await new Promise((r) => setTimeout(r, 1000 * 2 ** item.attempts));
      if (item.state === "retrying") item.state = "queued";
    } else {
      item.state = "failed";
    }
  }
}

function put(item, target) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open(target.method, target.url);
    for (const [k, v] of Object.entries(target.headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => {
      item.loaded = e.loaded;
      renderQueue();
    };
    xhr.onload = () => {
      item.xhr = undefined;
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(Object.assign(new Error(`Storage rejected upload (HTTP ${xhr.status})`), { status: xhr.status === 403 ? 503 : xhr.status }));
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.onabort = () => reject(new Error("Upload aborted"));
    xhr.ontimeout = () => reject(new Error("Upload timed out"));
    xhr.send(item.file);
  });
}

function retry(item) {
  item.attempts = 0;
  item.state = "queued";
  renderQueue();
  pump();
}

const LABELS = {
  queued: "Waiting",
  hashing: "Preparing",
  uploading: "Uploading",
  verifying: "Verifying",
  retrying: "Retrying soon",
  interrupted: "Interrupted",
  failed: "Failed",
  done: "Uploaded",
};

function renderQueue() {
  const visible = queue.filter((q) => q.batchId === currentBatchId);
  const unfinished = visible.filter((q) => q.state !== "done");
  const stuck = visible.filter((q) => q.state === "failed" || q.state === "interrupted");
  const done = visible.length - unfinished.length;
  const summary = $("#queue-summary");
  summary.className = stuck.length ? "summary warn" : "summary";
  summary.textContent = !visible.length
    ? ""
    : unfinished.length === 0
      ? `${done} upload${done > 1 ? "s" : ""} finished.`
      : stuck.length
        ? `${stuck.length} upload${stuck.length > 1 ? "s" : ""} did not finish. ${done} of ${visible.length} uploaded.`
        : `Uploading ${done} of ${visible.length} finished. Keep this page open.`;
  if (stuck.length) summary.append(" ", el("button", { type: "button", textContent: "Retry all", onclick: () => stuck.forEach(retry) }));

  $("#queue").replaceChildren(
    ...visible
      .filter((q) => q.state !== "done")
      .concat(visible.filter((q) => q.state === "done").slice(-3))
      .map((q) => {
        const pct = q.file.size ? Math.round((q.loaded / q.file.size) * 100) : 0;
        const status = q.state === "done" && q.duplicate ? "Already in batch" : LABELS[q.state];
        return el(
          "li",
          {},
          el("span", { textContent: `${q.file.name} · ${fmtBytes(q.file.size)}` }),
          el(
            "span",
            { className: `state-${q.state}`, title: q.error ?? "" },
            q.state === "uploading" ? `${status} ${pct}%` : status,
            q.state === "failed" || q.state === "interrupted" ? el("button", { type: "button", textContent: "Retry", onclick: () => retry(q) }) : null,
          ),
          el("progress", { max: 100, value: q.state === "done" ? 100 : pct }),
        );
      }),
  );
}

// Backgrounding: iOS Safari may suspend or kill in-flight requests when the tab
// is hidden. Requests that fail while hidden are marked "interrupted", never done,
// and any requests that stalled are restarted when the page is visible again.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  for (const q of queue) {
    if (q.state === "interrupted") retry(q);
  }
  renderQueue();
});
window.addEventListener("beforeunload", (e) => {
  if (queue.some((q) => q.state !== "done" && q.state !== "failed")) e.preventDefault();
});

// ---------- Wiring ----------

$("#retention").addEventListener("change", async (e) => {
  const select = e.target;
  const days = select.value === "" ? null : Number(select.value);
  if (days !== null) {
    const cutoff = Date.now() - days * 24 * 3600_000;
    const due = ownedBatches.filter((b) => Date.parse(b.updatedAt) <= cutoff).length;
    const message = due
      ? `${due} of your batches ${due === 1 ? "has" : "have"} had no activity for ${days} days and will be permanently deleted within the hour. Continue?`
      : `Batches you own will be permanently deleted ${days} days after their last activity. Continue?`;
    if (!confirm(message)) {
      await loadBatches();
      return;
    }
  }
  await api("/settings", { method: "PUT", body: JSON.stringify({ retentionDays: days }) });
  await loadBatches();
});

$("#new-batch").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { batch } = await api("/batches", { method: "POST", body: JSON.stringify({ title: e.target.title.value }) });
  e.target.reset();
  location.hash = `#/b/${batch.id}`;
});

for (const input of [$("#camera-input"), $("#file-input")]) {
  input.addEventListener("change", () => {
    addFiles([...input.files]);
    input.value = "";
  });
}

const saveBatch = async () => {
  if (!currentBatchId) return;
  await api(`/batches/${currentBatchId}`, {
    method: "PATCH",
    body: JSON.stringify({ title: $("#batch-title").value, notes: $("#batch-notes").value }),
  });
};
$("#batch-title").addEventListener("change", saveBatch);
$("#batch-notes").addEventListener("change", saveBatch);

$("#new-grant").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const { manifestUrl } = await api(`/batches/${currentBatchId}/grants`, {
    method: "POST",
    body: JSON.stringify({
      label: form.label.value,
      expiresInHours: Number(form.expiresInHours.value),
      includeOriginals: form.includeOriginals.checked,
      allowMarkProcessed: form.allowMarkProcessed.checked,
    }),
  });
  form.reset();
  $("#new-link-url").value = manifestUrl;
  $("#new-link").hidden = false;
  await loadBatch();
});
$("#copy-link").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#new-link-url").value);
  $("#copy-link").textContent = "Copied";
  setTimeout(() => ($("#copy-link").textContent = "Copy"), 1500);
});

$("#new-member").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  await api(`/batches/${currentBatchId}/members`, { method: "POST", body: JSON.stringify({ email: form.email.value, role: form.elements.role.value }) });
  form.reset();
  await loadBatch();
});

$("#leave-batch").addEventListener("click", async () => {
  if (!confirm("Remove this shared batch from your list? The owner would have to share it again.")) return;
  await api(`/batches/${currentBatchId}/members/${encodeURIComponent(currentUser)}`, { method: "DELETE" });
  location.hash = "";
});

$("#delete-batch").addEventListener("click", async () => {
  if (queue.some((q) => q.batchId === currentBatchId && q.state !== "done" && q.state !== "failed")) {
    alert("Wait for uploads to finish first.");
    return;
  }
  if (!confirm("Delete this batch, all its photos, and all its agent links? This cannot be undone.")) return;
  await api(`/batches/${currentBatchId}`, { method: "DELETE" });
  location.hash = "";
});

window.addEventListener("hashchange", () => {
  route().catch(showError);
  renderQueue();
});
window.addEventListener("unhandledrejection", (e) => showError(e.reason));

function showError(err) {
  if (err?.status === 401) {
    document.body.replaceChildren(el("p", { textContent: "Your Cloudflare Access session expired. Reload the page to sign in again." }));
    return;
  }
  alert(err?.message ?? String(err));
}

api("/me")
  .then(({ email }) => {
    currentUser = email;
    $("#me").textContent = email;
  })
  .catch(showError);
route().catch(showError);
