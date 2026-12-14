// Owner UI. Served only behind Cloudflare Access; every /api call is also checked by the Worker.
import { autosaver } from "./autosave.js";
import { normalizeContentType } from "./formats.js";
import { confirmsName, deleteSummary } from "./confirm-name.js";
import { clearUndoAfterTyping } from "./undo-history.js";
import { watchUpload } from "./upload-timeout.js";
import { uploadRows } from "./upload-rows.js";
import { heroFor } from "./hero.js";

const $ = (sel) => document.querySelector(sel);
const CONCURRENCY = 3;
const MAX_ATTEMPTS = 4;

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    credentials: "same-origin",
    headers: typeof options.body === "string" ? { "Content-Type": "application/json", ...options.headers } : options.headers,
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
let images = [];
let filter = "All";
let page = "photos";
let photoId = null;
/** The photo just moved to Trash, named on Photos. */
let trashedId = null;
/** The photo whose Move to Trash is asking in place, and whether Delete batch is. */
let askTrash = null;
let askDelete = false;
let gridScrollY = 0;
let gridReturnY = 0;
// iPhone camera captures all arrive named image.jpg, so the app names photos by their place in
// the batch, the same number agents see as position. The original filename is kept for downloads.
const photoName = (img) => `Photo ${img.position}`;
// Skipped counts as handled for agents, but for people it is a to-do, so the UI keeps it apart from Processed.
const markText = (mark) => (mark.outcome === "skipped" ? "↷ Skipped" : "✓ Processed");
const markState = (mark) => (!mark ? "Unprocessed" : mark.outcome === "skipped" ? "Skipped" : "Processed");
const markClass = (mark) => (!mark ? "mark todo" : mark.outcome === "skipped" ? "mark skipped" : "mark");
// "5 processed, 1 skipped of 11", or "5 of 11 processed" when nothing is skipped.
const progressText = (processed, skipped, total) =>
  skipped ? `${processed} processed, ${skipped} skipped of ${total}` : `${processed} of ${total} processed`;
const roleName = { owner: "Owner", editor: "Can edit", viewer: "Can view" };
const shortDate = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
/** The earliest of these ISO times, skipping null, or null when there are none. */
const earliest = (...times) => times.filter(Boolean).sort()[0] ?? null;
/** When a batch is deleted: its retention date or, while it is empty, its empty date, whichever comes first. */
const batchDeletesAt = (b) => earliest(b.deletesAt, b.clearsAt);
/**
 * When a batch would be deleted if its last photo moved to Trash now: 14 days on, or sooner when the owner's
 * retention period, which moving to Trash also restarts, is shorter. The period is deletesAt minus updatedAt.
 */
const emptiedDeletesAt = (b) => {
  const after = (ms) => new Date(Date.now() + ms).toISOString();
  return earliest(after(14 * 24 * 3600_000), b.deletesAt && after(Date.parse(b.deletesAt) - Date.parse(b.updatedAt)));
};
// loading comes before src: Safari starts the download when src is assigned, so setting loading afterwards loads every photo at once.
const preview = (id, className = "") => el("img", { loading: "lazy", src: `/api/images/${id}/preview`, alt: "", className });
// The photo screen's photo, sized from the batch before it downloads so nothing under it moves when it arrives.
const hero = (img) => {
  const node = heroFor($("#photo-detail .hero"), img.id, () => preview(img.id, "hero"));
  if (img.previewSize) node.style.aspectRatio = `${img.previewSize.width} / ${img.previewSize.height}`;
  return node;
};
const action = (textContent, onclick, className = "") => el("button", { type: "button", textContent, onclick, className });
const batchUrl = (panel = "photos") => `#/b/${currentBatchId}${panel === "photos" ? "" : `/${panel}`}`;
// Grids and lists show the small thumbnail; only the photo screen loads the full preview.
// loading comes before src because Safari starts the download when src is assigned.
const thumbnail = (id, className = "") => el("img", { loading: "lazy", src: `/api/images/${id}/thumbnail`, alt: "", className });

// ---------- Auto-saved text ----------
// Photo notes and the batch's name and notes save as they are typed. Fields are keyed
// "photo:<batch>:<image>" and "batch:<batch>:title|notes". Saving updates the cached batch
// response in place, so a redraw (an upload finishing, say) shows the saved text.
const autosave = autosaver(
  async (key, value, { keepalive }) => {
    const [kind, batchId, target] = key.split(":");
    const cached = batchCache.get(batchId);
    if (kind === "photo") {
      const { image } = await api(`/images/${target}`, { method: "PATCH", body: JSON.stringify({ note: value }), keepalive });
      const img = cached?.images.find((i) => i.id === target);
      if (img) img.note = image.note;
    } else {
      const { batch } = await api(`/batches/${batchId}`, { method: "PATCH", body: JSON.stringify({ [target]: value }), keepalive });
      if (cached) Object.assign(cached.batch, batch);
      if (batchId === currentBatchId) $("#title").textContent = batch.title;
    }
    savedEdits++;
  },
  { onChange: (key) => showSaveState(key, true) },
);
/** Counts finished saves, so a batch response requested before one is not drawn over it. */
let savedEdits = 0;

/** Shows a field's save state wherever it is on screen; with `report`, a failure nobody can see is reported at once. */
function showSaveState(key, report = false) {
  const { state, error } = autosave.status(key);
  const nodes = document.querySelectorAll(`[data-autosave="${key}"]`);
  const reason =
    error?.status === 401
      ? "your sign-in expired. Copy your text, then reload the page"
      : error instanceof TypeError
        ? "no connection"
        : error?.message;
  if (report && state === "error" && ![...nodes].some((n) => n.checkVisibility())) {
    const [kind, batchId, target] = key.split(":");
    const img = kind === "photo" && batchCache.get(batchId)?.images.find((i) => i.id === target);
    alert(`${img ? `The note on ${photoName(img)}` : `The batch ${target === "title" ? "name" : "notes"}`} didn't save: ${reason}. Open it again to retry.`);
  }
  for (const node of nodes) {
    node.classList.toggle("save-failed", state === "error");
    node.replaceChildren(
      ...(state === "error"
        ? [`Not saved: ${reason}. `, action("Retry", () => autosave.flush(key), "link")]
        : [{ pending: "Saving…", saving: "Saving…", saved: "Saved", idle: "" }[state]]),
    );
  }
}

async function route() {
  const match = location.hash.match(/^#\/b\/(bat_[0-9a-f]+)(?:\/(access|trash|details|uploads|photo\/(img_[0-9a-f]+)))?$/);
  const id = match?.[1] ?? null;
  const from = currentBatchId === id ? page : null;
  // Coming back from a photo returns the grid to where it was; every other page starts at the top.
  if (from === "photos" && match?.[3]) gridScrollY = window.scrollY;
  if (currentBatchId !== id) {
    images = [];
    currentRole = null;
    filter = "All";
    trashedId = null;
    $("#queue-summary").classList.remove("complete");
  }
  currentBatchId = id;
  photoId = match?.[3];
  page = photoId ? "photo" : match?.[2] || "photos";
  gridReturnY = from === "photo" && page === "photos" ? gridScrollY : 0;
  const view = id ? "batch" : location.hash === "#/settings" ? "settings" : location.hash === "#/new" ? "new" : "batches";
  document.querySelectorAll(":popover-open").forEach((p) => p.hidePopover());
  $("#new-link").hidden = true;
  askTrash = null;
  askDelete = false;
  $("#delete-name").value = "";
  $("#new-link-url").value = "";
  newLinkInstructions = "";
  if (id) {
    // Keep the current screen until the batch can be drawn: at once from its last
    // response, which the refresh below then brings up to date, or else once it loads.
    const cached = batchCache.get(id);
    if (cached) renderBatch(cached, true);
    await loadBatch(!cached);
    return;
  }
  // Like a batch, Batches and Settings keep the current screen until their data can be drawn,
  // so their lists and your email do not push the page down as they arrive.
  if (view !== "new") {
    const hash = location.hash;
    await Promise.all([loadBatches(), view === "settings" ? me : null]);
    if (location.hash !== hash) return;
  }
  for (const section of document.querySelectorAll("main > section")) section.hidden = section.id !== `${view}-view`;
  $("#back").textContent = view === "batches" ? "Photo Inbox" : "‹ Batches";
  $("#back").classList.toggle("brand", view === "batches");
  $("#back").href = "#";
  $("#settings-link").hidden = view !== "batches";
  $("#role").hidden = true;
  window.scrollTo(0, 0);
}

let ownedBatches = [];
async function loadBatches() {
  const [{ batches }, settings] = await Promise.all([api("/batches"), api("/settings")]);
  ownedBatches = batches.filter((b) => b.role === "owner");
  $("#retention").value = settings.retentionDays === null ? "" : String(settings.retentionDays);
  if ($("#retention").value !== (settings.retentionDays === null ? "" : String(settings.retentionDays))) {
    // A period set through the API that is not one of the presets.
    $("#retention").append(
      el("option", { value: String(settings.retentionDays), textContent: `${settings.retentionDays} days after last activity` }),
    );
    $("#retention").value = String(settings.retentionDays);
  }
  for (const [list, items, empty] of [
    ["#batch-list", ownedBatches, "No batches yet."],
    ["#shared-list", batches.filter((b) => b.role !== "owner"), "No shared batches."],
  ]) {
    $(list).replaceChildren(
      ...items.map((b) =>
        el(
          "li",
          {},
          el(
            "a",
            { href: `#/b/${b.id}`, className: "row" },
            b.coverId ? thumbnail(b.coverId, "thumb") : null,
            el(
              "div",
              {},
              el("strong", { textContent: b.title }),
              el("small", { textContent: progressText(b.processedCount - b.skippedCount, b.skippedCount, b.uploadedCount) }),
              b.role !== "owner" ? el("small", { textContent: `${b.ownerEmail} shared this batch · ${roleName[b.role]}` }) : null,
              b.pendingCount || b.failedCount
                ? el("span", { className: "attention", textContent: "Uploads need attention" })
                : null,
              batchDeletesAt(b) ? el("small", { textContent: `Deletes ${shortDate(batchDeletesAt(b))}` }) : null,
            ),
          ),
        ),
      ),
    );
    if (!items.length) $(list).append(el("li", { className: "meta", textContent: empty }));
  }
}

/** The last response for each batch opened, so switching its tabs or coming back to it draws at once. */
const batchCache = new Map();
let lastLoad = 0;
async function loadBatch(navigating = false, landedId) {
  const id = currentBatchId;
  if (!id) return;
  const load = ++lastLoad;
  const saves = savedEdits;
  const data = await api(`/batches/${id}`);
  if (saves !== savedEdits) {
    // A save finished meanwhile, and this response may not include it.
    if (id === currentBatchId && load === lastLoad) await loadBatch(navigating, landedId);
    return;
  }
  batchCache.set(id, data);
  if (id !== currentBatchId || load !== lastLoad) return;
  renderBatch(data, navigating);
  // Only the upload's own refresh can animate the first tile, never a filter or a return to the grid.
  if (landedId && page === "photos" && !window.scrollY) {
    const first = $("#images a");
    if (first?.hash !== batchUrl(`photo/${landedId}`)) return;
    const photo = first.querySelector("img");
    const settle = () => {
      if (photo.isConnected && !document.hidden && !window.scrollY) photo.classList.add("landed");
    };
    if (photo.complete && photo.naturalWidth) settle();
    else photo.addEventListener("load", settle, { once: true });
  }
}

function renderBatch({ batch, images: result, grants, members, shareRoles }, navigating) {
  images = result;
  currentRole = batch.role;
  const isOwner = batch.role === "owner";
  const canEdit = batch.role !== "viewer";
  const rolePicker = $("#new-member select");
  rolePicker.disabled = !shareRoles?.includes("viewer");
  if (rolePicker.disabled) rolePicker.value = "editor";
  $("#viewer-help").hidden = rolePicker.disabled;
  if ((page === "access" && !isOwner) || (["uploads", "trash"].includes(page) && !canEdit)) {
    location.replace(batchUrl());
    return;
  }
  const subpage = !["photos", "access", "trash", "details"].includes(page);
  $("#batch-heading").hidden = subpage;
  $("#back").textContent = subpage ? `‹ ${batch.title}` : "‹ Batches";
  $("#back").href = subpage ? batchUrl() : "#";
  // People on someone else's batch see what they can do; owners need no label.
  $("#role").hidden = isOwner;
  $("#role").textContent = roleName[currentRole];
  $("#title").textContent = batch.title;
  $("#batch-summary").textContent = batch.notes;
  // A short preview, only when there are notes. Details keeps it too, though the full notes are below,
  // so opening Details does not move the tabs under the thumb.
  $("#batch-summary").hidden = !batch.notes.trim();
  for (const node of document.querySelectorAll("[data-panel]")) node.hidden = node.dataset.panel !== page;
  for (const node of document.querySelectorAll("[data-page]")) {
    node.href = batchUrl(node.dataset.page);
    if (node.dataset.page === page) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  }
  for (const node of document.querySelectorAll("[data-owner-only]")) node.hidden = !isOwner;
  for (const node of document.querySelectorAll("[data-edit]")) node.hidden = !canEdit;
  $("#leave-batch").hidden = isOwner;
  // Deleting a batch asks in place and waits for its name, because it cannot be undone.
  $("#delete-batch").hidden = !isOwner || askDelete;
  $("#delete-confirm").hidden = !isOwner || !askDelete;
  $("#delete-name").placeholder = batch.title;
  $("#delete-summary").textContent = deleteSummary(
    result.filter((img) => img.status === "uploaded").length,
    (grants ?? []).filter((g) => !g.revokedAt).length,
  );
  $("#delete-confirmed").disabled = !confirmsName($("#delete-name").value, batch.title);
  $("#deletes-at").hidden = !batchDeletesAt(batch);
  $("#deletes-at").textContent = batchDeletesAt(batch) ? `Deletes ${shortDate(batchDeletesAt(batch))}` : "";
  $("#shared-by").hidden = isOwner;
  $("#shared-by").textContent = isOwner ? "" : `Shared with you by ${batch.ownerEmail}`;
  for (const field of ["title", "notes"]) {
    const input = $(`#batch-${field}`);
    const key = `batch:${batch.id}:${field}`;
    input.readOnly = !canEdit;
    // Outside Details, or on arriving there, show the text not saved yet, else the saved text.
    // Otherwise someone is on Details and may be typing, so the field keeps what they typed.
    if (navigating || page !== "details" || !canEdit) input.value = (canEdit ? autosave.draft(key) : undefined) ?? batch[field];
    $(`#batch-${field}-state`).dataset.autosave = key;
    showSaveState(key);
  }
  renderImages(grants);
  renderQueue();
  if (isOwner) {
    renderGrants(grants);
    renderMembers(members, batch.ownerEmail);
  }
  for (const section of document.querySelectorAll("main > section")) section.hidden = section.id !== "batch-view";
  $("#back").classList.remove("brand");
  $("#settings-link").hidden = true;
  if (navigating) window.scrollTo(0, gridReturnY);
}

function renderImages(grants) {
  const uploaded = images.filter((i) => i.status === "uploaded" && !i.trashed);
  const trashed = images.filter((i) => i.trashed);
  const { batch } = batchCache.get(currentBatchId);
  $("#trash-count").textContent = `(${trashed.length})`;
  $("#trash").replaceChildren(
    ...trashed.map((img) =>
      el(
        "li",
        {},
        thumbnail(img.id, "thumb"),
        el(
          "div",
          {},
          el("strong", { textContent: photoName(img) }),
          // Its own 14 days, unless the whole batch is deleted first. While the batch has photos,
          // marking them all processed can empty Trash sooner, so the date is only a deadline.
          el("small", {
            textContent: `${batch.clearsAt ? "Deletes" : "Deletes by"} ${shortDate(earliest(img.trashed.expiresAt, batchDeletesAt(batch)))}`,
          }),
        ),
        action("Restore", () => restoreImage(img)),
      ),
    ),
  );
  if (!trashed.length) $("#trash").append(el("li", { className: "meta", textContent: "Trash is empty." }));
  const moved = trashed.find((img) => img.id === trashedId);
  $("#trashed").hidden = !moved;
  $("#trashed").textContent = moved ? `${photoName(moved)} is in Trash.` : "";
  const tally = (state) => uploaded.filter((img) => markState(img.processed) === state).length;
  $("#photo-count").textContent = progressText(tally("Processed"), tally("Skipped"), uploaded.length);
  for (const b of $("#filters").children) b.setAttribute("aria-pressed", String(b.textContent === filter));
  // Newest first, so a photo just taken appears right under the capture buttons instead of
  // below every older photo. Agents still get the batch in upload order from the manifest.
  const shown = uploaded.filter((img) => filter === "All" || markState(img.processed) === filter).reverse();
  $("#images").replaceChildren(
    ...shown.map((img) =>
      el(
        "li",
        {},
        el(
          "a",
          { href: batchUrl(`photo/${img.id}`) },
          thumbnail(img.id),
          // Handled photos say so beside their name; unprocessed photos say nothing, so what is left stands out.
          el(
            "div",
            { className: "caption" },
            el("span", { textContent: photoName(img) }),
            img.processed ? el("span", { className: markClass(img.processed), textContent: markText(img.processed) }) : null,
          ),
          // The note's first line, so a note is noticed without opening the photo. It comes with the batch, so it costs no request.
          img.note ? el("small", { className: "tile-note", textContent: img.note, title: img.note }) : null,
        ),
      ),
    ),
  );
  if (!shown.length)
    $("#images").append(el("li", { className: "meta", textContent: uploaded.length ? "No matches." : "No photos yet." }));
  if (page !== "photo") return;
  const img = uploaded.find((i) => i.id === photoId);
  if (!img) {
    location.replace(batchUrl());
    return;
  }
  const detail = $("#photo-detail");
  // A reload (an upload finishing, say) redraws this screen; keep the note being typed, exactly as typed, and its cursor.
  const focused = document.activeElement?.id === "photo-note" && document.activeElement;
  const typing = focused && { value: focused.value, selection: [focused.selectionStart, focused.selectionEnd] };
  detail.replaceChildren(
    el("h1", { textContent: photoName(img) }),
    el("p", { className: "meta", textContent: `${img.filename} · uploaded ${new Date(img.uploadedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` }),
    hero(img),
  );
  // One status line, the same status text as the grid. Who set it, when and why come last on the
  // screen, so marking a photo never moves the note or the buttons under the thumb.
  detail.append(
    el(
      "p",
      { className: "status" },
      el("span", {
        className: markClass(img.processed),
        textContent: img.processed ? markText(img.processed) : "Unprocessed",
      }),
    ),
  );
  if (currentRole === "viewer") {
    if (img.note) detail.append(el("small", { textContent: "Note" }), el("p", { className: "note-text", textContent: img.note }));
  } else {
    const key = `photo:${currentBatchId}:${img.id}`;
    const input = el("textarea", {
      id: "photo-note",
      rows: 2,
      maxLength: 1000,
      placeholder: "Context for whoever processes this photo",
      value: typing ? typing.value : (autosave.draft(key) ?? img.note),
      // img is the cached image, which a save updates, so img.note is always the saved note.
      oninput: () => autosave.edit(key, input.value, img.note),
      onblur: () => autosave.flush(key),
    });
    const state = el("small", { className: "save-state", role: "status" });
    state.dataset.autosave = key;
    detail.append(el("div", { className: "note" }, el("label", {}, "Note (optional)", input), state));
    showSaveState(key);
    if (typing) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(...typing.selection);
    }
  }
  // Every action is a button: the next step is primary, the rest secondary, and the destructive one stands apart.
  if (currentRole !== "viewer")
    detail.append(
      el(
        "div",
        { className: "detail-actions" },
        action(img.processed ? "Unmark processed" : "Mark processed", () => toggleProcessed(img), img.processed ? "" : "primary"),
        img.processed ? null : action("Skip…", () => skipImage(img)),
      ),
      // Its own row, so Skip… appearing or going does not slide it sideways.
      el(
        "div",
        { className: "detail-actions" },
        el("a", { href: `/api/images/${img.id}/original`, className: "button", textContent: "Download original" }),
      ),
      // Moving to Trash asks in place, under the button, instead of in a browser dialog.
      askTrash === img.id
        ? el(
            "div",
            { className: "confirm" },
            ...(images.filter((i) => !i.trashed).length === 1
              ? [
                  el("p", { textContent: `${photoName(img)} is the last photo. The batch is deleted with it.` }),
                  el("p", { className: "meta", textContent: `Deletes ${shortDate(emptiedDeletesAt(batchCache.get(currentBatchId).batch))}` }),
                ]
              : [el("p", { textContent: `${photoName(img)} goes to Trash. It is deleted for good after 14 days, or sooner once every other photo is marked processed.` })]),
            el(
              "div",
              { className: "detail-actions" },
              action("Cancel", () => askToTrash(null)),
              action("Move to Trash", () => trashImage(img), "danger"),
            ),
          )
        : el("div", { className: "detail-actions apart" }, action("Move to Trash", () => askToTrash(img.id), "danger")),
    );
  if (img.processed) {
    const by = img.processed.by;
    const marker = by.startsWith("agent:") ? grants?.find((g) => g.id === by.slice(6))?.label || by : by;
    detail.append(
      el(
        "div",
        { className: "mark-detail" },
        el("small", { textContent: `${markText(img.processed).slice(2)} by ${marker} · ${fmtDate(img.processed.at)}` }),
        img.processed.reason ? el("p", { textContent: `Reason: ${img.processed.reason}` }) : null,
      ),
    );
  }
}

/** Redraws the photo with or without the in-place confirm, keeping focus on its red button. */
function askToTrash(id) {
  askTrash = id;
  renderBatch(batchCache.get(currentBatchId));
  [...document.querySelectorAll("#photo-detail .danger")].at(-1)?.focus();
}

async function trashImage(img) {
  askTrash = null;
  await api(`/images/${img.id}`, { method: "DELETE" });
  trashedId = img.id;
  await loadBatch();
}

function renderMembers(members, owner) {
  $("#members").replaceChildren(
    el("li", {}, el("div", {}, el("strong", { textContent: owner }), el("small", { textContent: "Owner (you)" }))),
    ...members.map((m) =>
      el(
        "li",
        {},
        el("div", {}, el("strong", { textContent: m.email }), el("small", { textContent: roleName[m.role] })),
        el("button", { type: "button", className: "danger", textContent: "Remove", onclick: () => removeMember(m.email) }),
      ),
    ),
  );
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
              g.revokedAt
                ? `Revoked ${fmtDate(g.revokedAt)}`
                : g.active
                  ? `Expires ${fmtDate(g.expiresAt)}`
                  : `Expired ${fmtDate(g.expiresAt)}`,
              g.includeOriginals ? "originals included" : "JPEGs only",
              g.canMarkProcessed ? "can mark processed" : "read-only",
              g.lastUsedAt ? `last used ${fmtDate(g.lastUsedAt)}` : "never used",
            ].join(" · "),
          }),
        ),
        // Offered while the link has under 6 days left, including after it expired, so a link just extended to 7 days has no button.
        !g.revokedAt && Date.parse(g.expiresAt) < Date.now() + (EXTEND_HOURS - 24) * 3600_000
          ? el("button", { type: "button", textContent: "Extend 7 days", onclick: () => extendGrant(g) })
          : null,
        // An expired link can still be extended, so revoking it is what makes it permanently dead.
        !g.revokedAt
          ? el("button", { type: "button", className: "danger", textContent: "Revoke", onclick: () => revokeGrant(g) })
          : null,
      ),
    ),
  );
}

async function toggleProcessed(img) {
  await api(`/images/${img.id}/processed`, { method: img.processed ? "DELETE" : "PUT" });
  await loadBatch();
}

async function skipImage(img) {
  const reason = prompt(`Why skip ${photoName(img)}? It will count as handled.`)?.trim();
  if (!reason) return;
  await api(`/images/${img.id}/processed`, { method: "PUT", body: JSON.stringify({ outcome: "skipped", reason }) });
  await loadBatch();
}

/** Discards an incomplete upload, which skips Trash. */
async function deleteImage(img) {
  if (!confirm(`Discard the incomplete upload of ${img.filename}?`)) return;
  await api(`/images/${img.id}`, { method: "DELETE" });
  // Otherwise a copy kept in this browser would upload the discarded photo again on the next load.
  await forgetFile(img.clientId);
  await loadBatch();
}

async function restoreImage(img) {
  await api(`/images/${img.id}/restore`, { method: "POST" });
  await loadBatch();
}

const EXTEND_HOURS = 168;
async function extendGrant(g) {
  const message = g.active
    ? "Extend this link to 7 days from now? Agents using it keep access until then."
    : "This link has expired. Extending it makes it work again for 7 days, for anyone who still has a copy of it. Continue?";
  if (!confirm(message)) return;
  await api(`/grants/${g.id}`, { method: "PATCH", body: JSON.stringify({ expiresInHours: EXTEND_HOURS }) });
  await loadBatch();
}

async function revokeGrant(g) {
  if (!confirm(g.active ? "Revoke this link? Agents using it lose access immediately." : "Revoke this expired link? Once revoked, it can never be extended.")) return;
  await api(`/grants/${g.id}`, { method: "DELETE" });
  await loadBatch();
}

// ---------- Upload queue ----------
// Each selected file gets a clientId once; every retry reuses it, so the server
// returns the same image row instead of creating a duplicate. A file only shows
// as done after the server has verified the object in R2.

/** @type {Array<{file: File, batchId: string, clientId: string, claim: Promise<(() => void) | null>, state: string, loaded: number, attempts: number, error?: string, imageId?: string, name?: string, xhr?: XMLHttpRequest, node?: HTMLElement}>} */
const queue = [];
let active = 0;
let largeActive = false;

// The queue lives in page memory, and a photo just taken with the camera may exist nowhere
// else. So each queued file is also kept in this browser (IndexedDB) until the server has
// verified it, and a reload or a reopened tab resumes it under the same clientId. Keeping
// is best effort: where the browser refuses (private browsing, storage full), the upload
// runs as before and a reload leaves an incomplete upload to select again.
let uploadDb;
async function uploadStore(mode, request) {
  uploadDb ??= new Promise((resolve, reject) => {
    const open = indexedDB.open("photo-inbox", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("uploads", { keyPath: "clientId" });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const db = await uploadDb;
  return new Promise((resolve, reject) => {
    const tx = db.transaction("uploads", mode);
    const req = request(tx.objectStore("uploads"));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
async function keepFile(item, rejected = false) {
  const { file, batchId, clientId } = item;
  try {
    const { email: user } = await me;
    await uploadStore("readwrite", (s) => s.put({ clientId, batchId, user, file, rejected, addedAt: Date.now() }));
    item.backup = "saved";
  } catch {
    item.backup = "failed";
    renderQueue();
  }
}
const forgetFile = (clientId) => uploadStore("readwrite", (s) => s.delete(clientId)).catch(() => {});

// A tab holds this lock for as long as a file is in its queue, so a second tab that loads
// meanwhile does not upload the same kept file again. Resolves to the release function, or
// null when another tab has the file.
function claimUpload(clientId) {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    // The lock is held until the promise returned to request() settles.
    const hold = (lock) => (lock ? new Promise((unlock) => resolve(unlock)) : resolve(null));
    navigator.locks.request(`upload-${clientId}`, { ifAvailable: true }, hold).catch(() => resolve(() => {}));
  });
}

function enqueue(file, batchId, clientId, claim, rejected = false) {
  const item = { file, batchId, clientId, claim, state: "queued", loaded: 0, attempts: 0 };
  if (rejected || !normalizeContentType(file.type, file.name)) {
    item.state = "failed";
    item.unsupported = true;
  }
  queue.push(item);
  return item;
}

/** The file is on the server, or will never be: drop the kept copy and let other tabs have the clientId. */
function release(item) {
  item.claim.then((unlock) => unlock?.());
  return forgetFile(item.clientId);
}

const needsPreview = (file) => file.size > 20 * 1024 * 1024 && file.size <= 100 * 1024 * 1024 && normalizeContentType(file.type, file.name) !== null;

async function previewCopy(file) {
  const canvas = document.createElement("canvas");
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    } finally {
      bitmap.close();
    }
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.94));
    if (!jpeg) throw new Error("Encoding failed");
    return jpeg;
  } catch {
    throw Object.assign(new Error("Can’t make a preview on this device. Select a smaller JPEG."), { status: 422 });
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function addFiles(files) {
  if (!currentBatchId) return;
  const count = files.filter(needsPreview).length;
  const warning = `${count} ${count === 1 ? "photo is" : "photos are"} over 20 MiB. Upload the originals plus smaller JPEGs for previews and agents? Cancel skips only the large photos.`;
  if (count && !confirm(warning)) {
    files = files.filter((file) => !needsPreview(file));
  }
  for (const file of files) {
    const clientId = crypto.randomUUID().replaceAll("-", "");
    const item = enqueue(file, currentBatchId, clientId, claimUpload(clientId));
    keepFile(item);
  }
  renderQueue();
  pump();
}

/** Queues the files this user left unfinished in this browser, oldest first. */
async function resumeUploads(user) {
  const kept = await uploadStore("readonly", (s) => s.getAll()).catch(() => {
    $("#resume-warning").hidden = false;
    return [];
  });
  for (const entry of kept.filter((k) => k.user === user).sort((a, b) => a.addedAt - b.addedAt)) {
    const claim = claimUpload(entry.clientId);
    if (await claim) enqueue(entry.file, entry.batchId, entry.clientId, claim, entry.rejected).backup = "saved";
  }
  renderQueue();
  pump();
}

function pump() {
  while (active < CONCURRENCY) {
    // Only one large bitmap at a time on memory-constrained phones.
    const item = queue.find((q) => q.state === "queued" && (!largeActive || !needsPreview(q.file)));
    if (!item) break;
    if (needsPreview(item.file)) largeActive = true;
    active++;
    upload(item).finally(() => {
      if (needsPreview(item.file)) largeActive = false;
      active--;
      renderQueue(item);
      pump();
    });
  }
}

import { preparePhoto, PhotoReadError } from "./prepare.js";

async function upload(item) {
  item.attempts++;
  item.error = undefined;
  item.readError = undefined;
  try {
    item.state = "waiting";
    let lastUpdate = -100;
    item.sha256 ??= await preparePhoto(item.file, (loaded) => {
      if (loaded && loaded < item.file.size && performance.now() - lastUpdate < 100) return;
      if (loaded) lastUpdate = performance.now();
      item.state = "hashing";
      item.loaded = loaded;
      renderQueue();
    });

    let copy;
    if (needsPreview(item.file)) {
      item.state = "resizing";
      renderQueue();
      copy = await previewCopy(item.file);
    }
    item.state = "uploading";
    item.loaded = 0;
    renderQueue();
    const {
      image,
      upload: target,
      duplicate,
    } = await api(`/batches/${item.batchId}/uploads`, {
      method: "POST",
      body: JSON.stringify({
        clientId: item.clientId,
        filename: item.file.name,
        contentType: item.file.type,
        bytes: item.file.size,
        sha256: item.sha256,
      }),
    });
    item.imageId = target ? image.id : undefined;
    item.name = photoName(image);
    item.duplicate = duplicate;
    if (target || (copy && image.derivative !== "ready")) {
      if (target) await put(item, target);
      item.state = "verifying";
      renderQueue();
      await api(`/images/${image.id}/complete`, { method: "POST", body: copy });
    }
    item.loaded = item.file.size;
    release(item);
    // The file counts as unfinished until the grid has drawn it, so the Uploads notice above the grid
    // goes in the same frame as the photo arrives, instead of the grid jumping up and then back down.
    if (item.batchId === currentBatchId) await loadBatch(false, target && !duplicate ? image.id : undefined).catch(() => {});
    item.state = "done";
  } catch (err) {
    item.xhr = undefined;
    if (err instanceof PhotoReadError) {
      item.readError = err.message;
      item.state = "failed";
      return;
    }
    if (err.status === 415 && err.message === "unsupported_type") {
      // A newer Worker can reject a type this open tab still accepts.
      item.unsupported = true;
      item.state = "failed";
      keepFile(item, true);
      return;
    }
    const permanent =
      err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409 && err.status !== 429;
    if (item.state === "resizing") item.previewError = err.message;
    else item.error = err.message;
    // The batch or the upload is gone, or this user may no longer add to it: nothing left to resume.
    if (err.status === 403 || err.status === 404) {
      release(item);
      item.backup = "failed";
    }
    if (!permanent && document.visibilityState === "hidden") {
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
      else
        reject(
          Object.assign(new Error(`Storage rejected upload (HTTP ${xhr.status})`), {
            status: xhr.status === 403 ? 503 : xhr.status,
          }),
        );
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.onabort = () => reject(new Error("No upload progress for a minute. Check your connection and retry."));
    xhr.ontimeout = () => reject(new Error("Upload timed out"));
    watchUpload(xhr);
    xhr.send(item.file);
  });
}

function retry(item) {
  item.attempts = 0;
  item.previewError = undefined;
  item.state = "queued";
  renderQueue();
  pump();
}

function saveCopy(file) {
  const href = URL.createObjectURL(file);
  el("a", { href, download: file.name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** Gives up on a stuck upload: removes its incomplete photo and the copy kept in this browser. */
async function discard(item) {
  if (!confirm(`Discard ${item.name ?? item.file.name} and its browser copy? Make sure you have the original saved elsewhere.`)) return;
  const pending = images.find((img) => img.status === "pending" && img.clientId === item.clientId);
  const imageId = item.imageId ?? pending?.id;
  if (imageId) {
    await api(`/images/${imageId}`, { method: "DELETE" }).catch((err) => {
      if (err.status !== 404) throw err;
    });
  }
  queue.splice(queue.indexOf(item), 1);
  await release(item);
  // Reload first: redrawing from the old list would show the removed photo as an incomplete upload.
  if (item.batchId === currentBatchId) await loadBatch();
  else renderQueue();
}

const LABELS = {
  queued: "Waiting",
  waiting: "Waiting",
  hashing: "Preparing",
  resizing: "Making preview",
  uploading: "Uploading",
  verifying: "Verifying",
  retrying: "Retrying soon",
  interrupted: "Interrupted",
  failed: "Failed",
  done: "Uploaded",
};

function renderReadiness(incomplete) {
  const uploaded = images.filter((img) => img.status === "uploaded" && !img.trashed);
  const ready = uploaded.filter((img) => img.derivative === "ready").length;
  const failed = uploaded.filter((img) => img.derivative === "failed").length;
  const waiting = uploaded.length - ready - failed;
  const summary = $("#grant-readiness");
  summary.className = incomplete || failed || waiting ? "notice" : "";
  const title = uploaded.length ? `JPEGs ready: ${ready} of ${uploaded.length}` : "No uploaded photos yet";
  summary.replaceChildren(el("strong", { textContent: title }));
  if (waiting) summary.append(el("small", { textContent: `Awaiting JPEG conversion: ${waiting}` }));
  if (failed) summary.append(el("small", { textContent: `JPEG unavailable for ${failed} ${failed === 1 ? "photo" : "photos"}.` }));
  if (incomplete) {
    summary.append(
      el("small", { textContent: `${incomplete} pending ${incomplete === 1 ? "upload" : "uploads"}. Agents only see finished uploads.` }),
      el("a", { href: batchUrl("uploads"), textContent: "Review uploads" }),
    );
  }
}

$("#grant-dialog").addEventListener("toggle", (event) => {
  if (event.newState === "open") loadBatch();
});

const needsAttention = (q) => q.state === "failed" || q.state === "interrupted";

function renderQueue(settled) {
  const visible = queue.filter((q) => q.batchId === currentBatchId);
  const unfinished = visible.filter((q) => q.state !== "done");
  const stuck = visible.filter(needsAttention);
  const retryable = stuck.filter((q) => !q.unsupported);
  const done = visible.length - unfinished.length;
  // A resumed upload is known by its clientId before the server has answered with the image id.
  const pending = images.filter(
    (img) => img.status === "pending" && !visible.some((q) => q.imageId === img.id || q.clientId === img.clientId),
  );
  const attention = stuck.length + pending.length;
  if (page === "access") renderReadiness(unfinished.length + pending.length);
  $("#upload-link").hidden = currentRole === "viewer" || !(unfinished.length || pending.length);
  $("#upload-status").textContent = `${unfinished.length - stuck.length} uploading · ${attention} ${attention === 1 ? "needs" : "need"} attention`;
  const unsaved = unfinished.some((q) => q.backup === "failed");
  const warning = "No browser backup. You could lose a camera photo if you leave. Keep this page open or save a copy now.";
  if (unsaved) $("#upload-status").append(el("small", { textContent: warning }));
  if (stuck.some((q) => q.unsupported)) $("#upload-status").append(el("small", { textContent: "Unsupported format. Choose a JPEG copy instead." }));
  $("#pending").replaceChildren(
    ...pending.map((img) =>
      el(
        "li",
        {},
        el("strong", { textContent: `${photoName(img)} · ${img.filename}` }),
        " ",
        el("span", {
          className: img.uploadFailed ? "failed" : "attention",
          textContent: img.uploadFailed ? "Failed" : "Incomplete",
        }),
        el("p", { className: "meta", textContent: "Select this file again to finish the upload." }),
        action("Select file again", () => $("#file-input").click()),
        action("Discard", () => deleteImage(img), "danger"),
      ),
    ),
  );
  const summary = $("#queue-summary");
  summary.classList.add("summary");
  summary.classList.toggle("warn", stuck.length > 0);
  // A refresh or discarding a failed file isn't a successful upload. Keep the check through redraws.
  if (page !== "uploads" || !done || unfinished.length || pending.length) summary.classList.remove("complete");
  else if (settled?.batchId === currentBatchId && settled.state === "done") summary.classList.add("complete");
  summary.textContent = !visible.length
    ? ""
    : unfinished.length === 0
      ? `${done} upload${done > 1 ? "s" : ""} finished.`
      : stuck.length
        ? `${stuck.length} upload${stuck.length > 1 ? "s" : ""} did not finish. ${done} of ${visible.length} uploaded.`
        : `Uploading ${done} of ${visible.length} finished.`;
  if (retryable.length)
    summary.append(" ", action("Retry all", () => retryable.forEach(retry)));
  if (unsaved) summary.append(el("p", { className: "notice", textContent: warning }));

  $("#queue").replaceChildren(
    ...uploadRows(visible).map((q) => {
      const pct = q.file.size ? Math.round((q.loaded / q.file.size) * 100) : 0;
      const noBackup = q.backup === "failed" && q.state !== "done";
      let status = q.state === "done" && q.duplicate ? "Already in batch" : LABELS[q.state];
      if (q.unsupported) status = "Unsupported format";
      if (q.state === "failed" && q.previewError) status = q.previewError;
      return el(
        "li",
        {},
        q.readError ? el("small", { className: "read-error", textContent: q.readError }) : null,
        el("span", { textContent: `${q.name ?? q.file.name} · ${fmtBytes(q.file.size)}${noBackup ? " · No backup" : ""}` }),
        el(
          "span",
          { className: `state-${q.state}`, title: q.error ?? "" },
          ...(q.state === "hashing" || q.state === "uploading" ? [`${status} `, el("span", { className: "pct", textContent: `${pct}%` })] : [status]),
        ),
        q.unsupported
          ? el("small", { className: "upload-error", textContent: "Export the original as JPEG, then choose the JPEG in Photos." })
          : el("progress", { max: 100, value: q.state === "done" ? 100 : pct }),
        q.error && q.state !== "done" ? el("small", { className: "upload-error", textContent: q.error }) : null,
        needsAttention(q) || noBackup ? el(
          "div",
          { className: "upload-actions" },
          needsAttention(q) && !q.unsupported ? action("Retry", () => retry(q)) : null,
          q.unsupported || noBackup ? action("Save a copy", () => saveCopy(q.file)) : null,
          needsAttention(q) ? action("Discard", () => discard(q), "danger") : null,
        ) : null,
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
  if (queue.some((q) => q.state !== "done" && (q.state !== "failed" || q.backup !== "saved"))) e.preventDefault();
});
// Typed text is saved when the page is hidden or closed; keepalive lets the save outlive the page.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") autosave.flushAll({ keepalive: true });
});
window.addEventListener("pagehide", () => autosave.flushAll({ keepalive: true }));
window.addEventListener("beforeunload", (e) => {
  // A save that already failed may fail again, so ask before leaving with that text.
  if (autosave.failed()) e.preventDefault();
  autosave.flushAll({ keepalive: true });
});

// ---------- Wiring ----------

$("#camera").onclick = () => $("#camera-input").click();
$("#choose").onclick = () => $("#file-input").click();
$("#filters").onclick = (event) => {
  if (event.target.tagName !== "BUTTON") return;
  filter = event.target.textContent;
  renderImages();
};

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

// The batch name and notes save as they are typed. The server keeps the old name when it is
// emptied, so an empty name is not saved, and leaving the field puts the saved name back.
for (const field of ["title", "notes"]) {
  const input = $(`#batch-${field}`);
  const key = () => `batch:${currentBatchId}:${field}`;
  const saved = () => batchCache.get(currentBatchId).batch[field];
  input.addEventListener("input", () => {
    if (currentRole === "viewer") return;
    autosave.edit(key(), field === "title" && !input.value.trim() ? saved() : input.value, saved());
  });
  input.addEventListener("blur", () => {
    if (currentRole === "viewer") return;
    autosave.flush(key());
    if (field === "title" && !input.value.trim()) input.value = autosave.draft(key()) ?? saved();
  });
}
$("#edit-batch").addEventListener("submit", (e) => {
  e.preventDefault();
  autosave.flushAll();
});

$("#new-grant").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const id = currentBatchId;
  const { manifestUrl, instructions } = await api(`/batches/${id}/grants`, {
    method: "POST",
    body: JSON.stringify({
      label: form.label.value,
      expiresInHours: Number(form.expiresInHours.value),
      includeOriginals: form.includeOriginals.checked,
      allowMarkProcessed: form.allowMarkProcessed.checked,
    }),
  });
  if (id !== currentBatchId || page !== "access") return;
  form.reset();
  $("#grant-dialog").hidePopover();
  $("#new-link-url").value = manifestUrl;
  newLinkInstructions = instructions;
  $("#new-link").hidden = false;
  await loadBatch();
  // The link is shown only once, so bring it into view above the links list instead of leaving it where the form was.
  $("#new-link").scrollIntoView({ block: "nearest" });
});
let newLinkInstructions = "";
/** Shows a copy button's Copied label for a moment. Both labels stay in the button, so its width does not change. */
function showCopied(button) {
  button.classList.add("copied");
  clearTimeout(button.copiedTimer);
  button.copiedTimer = setTimeout(() => button.classList.remove("copied"), 1500);
}
$("#copy-instructions").addEventListener("click", async () => {
  await navigator.clipboard.writeText(newLinkInstructions);
  showCopied($("#copy-instructions"));
});
$("#copy-link").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#new-link-url").value);
  showCopied($("#copy-link"));
});

$("#new-member").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  await api(`/batches/${currentBatchId}/members`, {
    method: "POST",
    body: JSON.stringify({ email: form.email.value, role: form.elements.role.value }),
  });
  $("#person-dialog").hidePopover();
  form.reset();
  await loadBatch();
});

$("#leave-batch").addEventListener("click", async () => {
  if (!confirm("Remove this shared batch from your list? The owner would have to share it again.")) return;
  await api(`/batches/${currentBatchId}/members/${encodeURIComponent(currentUser)}`, { method: "DELETE" });
  location.hash = "";
});

const batchTitle = () => batchCache.get(currentBatchId).batch.title;
function askToDelete(ask) {
  askDelete = ask;
  $("#delete-name").value = "";
  renderBatch(batchCache.get(currentBatchId));
  (ask ? $("#delete-name") : $("#delete-batch")).focus();
}
$("#delete-batch").addEventListener("click", () => {
  if (queue.some((q) => q.batchId === currentBatchId && q.state !== "done" && q.state !== "failed")) {
    alert("Wait for uploads to finish first.");
    return;
  }
  askToDelete(true);
});
$("#delete-cancel").addEventListener("click", () => askToDelete(false));
$("#delete-name").addEventListener("input", () => {
  $("#delete-confirmed").disabled = !confirmsName($("#delete-name").value, batchTitle());
});
$("#delete-confirmed").addEventListener("click", async () => {
  if (!confirmsName($("#delete-name").value, batchTitle())) return;
  await api(`/batches/${currentBatchId}`, { method: "DELETE" });
  location.hash = "";
});

// Typing stays undoable only while its field is focused, so shaking the phone later does not offer "Undo Typing".
clearUndoAfterTyping();

window.addEventListener("hashchange", () => {
  // Every route shows another screen; a field left focused on the hidden one would keep the keyboard and its typing undoable.
  if (document.activeElement?.matches("input, textarea")) document.activeElement.blur();
  autosave.flushAll();
  route().catch(showError);
  renderQueue();
});
window.addEventListener("unhandledrejection", (e) => showError(e.reason));

function showError(err) {
  if (err?.status === 401) {
    document.body.replaceChildren(
      el("p", { textContent: "Your Cloudflare Access session expired. Reload the page to sign in again." }),
    );
    return;
  }
  alert(err?.message ?? String(err));
}

const me = api("/me");
me.then(({ email }) => {
  currentUser = email;
  $("#me").textContent = email;
  return resumeUploads(email);
}).catch(showError);
route().catch(showError);
