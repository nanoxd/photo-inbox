# photo-inbox

A private, web-based photo inbox for downstream AI work. You take or pick photos on a phone (iOS first, Android works too). They upload straight to a private R2 bucket and are grouped into **batches**. To hand a batch to an agent, you create an expiring, revocable **agent link** that serves a JSON manifest with stable image IDs, the image order, metadata, and download URLs. By default the agent can set and clear processed marks. Uncheck that permission for read-only access.

The app does no AI interpretation and has no spreadsheet integration. Agents do that with the images.

## How it works

| Piece | Cloudflare product | Notes |
| --- | --- | --- |
| Web UI + API | Workers (TypeScript, Hono) + static assets | `npm ci` copies PDF.js into `public/pdfjs/`. The Worker runs before every asset (`run_worker_first`). |
| Originals, agent JPEGs and thumbnails | R2 (private bucket) | No public access and no r2.dev URL. Browsers upload with presigned PUT URLs. |
| Batches, images, links | D1 | Schema in `migrations/`. |
| Sign-in | Cloudflare Access | Identifies the user. The Worker also checks the Access JWT on every UI and API request. |
| Batch permissions | D1 (`batches.owner_email`, `batch_members`) | Every batch belongs to one user and is private unless shared with selected people. |
| HEIC/PNG/… → JPEG | Images binding | Rotated upright, scaled to fit 2048 px, and all EXIF/XMP/IPTC removed. The app's photo grid and lists show a 640 px thumbnail made from that JPEG. |

### Users, ownership and sharing

Signing in through Access only proves who you are. The Access policy is the sign-in gate (for example, any `@fdp.io` address); it does not grant access to anyone's data. Every API request is then authorized in the Worker against D1:

| Action | Owner | Shared with (editor) | Anyone else |
| --- | --- | --- | --- |
| See the batch in their list, view photos (location-stripped JPEG previews) | ✓ | ✓ | 404 |
| Upload photos, retry or discard incomplete uploads, move photos to the trash and restore them | ✓ | ✓ | 404 |
| Mark photos processed, or clear the mark | ✓ | ✓ | 404 |
| Download originals (keep GPS location) | ✓ | ✓ | 404 |
| Rename the batch, edit its notes and photo notes | ✓ | ✓ | 404 |
| Delete the batch | ✓ | 403 | 404 |
| Set how long their own batches are kept (Settings) | ✓ (applies to batches they own) | — | — |
| Share with or unshare people, see who it is shared with | ✓ | 403 | 404 |
| Create or revoke agent links | ✓ | 403 | 404 |
| Remove themselves from a shared batch | — | ✓ | 404 |

* New batches are private. The owner shares a batch by entering a person's email address, and that person sees it after signing in with the same address (compared case-insensitively). Removing them takes effect on their next request.
* New shares default to **Can edit** in the form and API. Existing shared people keep edit access. The owner can explicitly choose **Can view** for previews, batch and photo notes, and processing status only. Viewers cannot access originals, uploads, trash, or management controls, and can remove themselves from a batch.
* Editors can remove any photo in the batch, including the owner's. Removed photos go to the batch's trash (see below).
* Access service tokens carry no email, so they cannot use the app.
* Agent links are separate, explicit grants on one batch and do not depend on membership (see below).

### Processed mark

Each photo has an optional processed mark (`processed: { at, by, outcome, reason }` or `null`), so a person or an agent working through a batch item by item can track where it is. `by` is the person's email, or `agent:<link id>` for an agent link. Setting it again keeps the first time and marker, so retries are safe. Viewers can see the mark; owners, editors, and agent links allowed to mark can change it.

* A mark is either `outcome: "done"` or `outcome: "skipped"` with a `reason` (up to 500 characters), for a photo that could not be processed, such as one too blurry to read. Send `PUT` with the body `{"outcome": "skipped", "reason": "…"}` to skip; no body marks it done. Skipped photos count as handled for agents (in the manifest's `counts.processed` and the `processed` filter, with `counts.skipped` giving how many of those were skipped) and show their reason to people on the batch, but they do not empty the trash: only done marks do. In the app, skipped photos say **↷ Skipped** in amber beside their name, and have their own **Skipped** filter and count ("5 processed, 1 skipped of 11"), apart from **Processed**. Clearing the mark clears the reason.
* People on the batch: the **Mark processed** / **Skip…** / **Unmark** buttons on each photo (`PUT` / `DELETE /api/images/:id/processed`).
* Agents: through an agent link that allows it. **Let the agent mark photos processed** is ticked by default when creating a link (the API's `allowMarkProcessed` defaults to `true`); untick it, or send `false`, for a read-only link. A link that allows it has `access.canMarkProcessed: true` and a `processedUrl` per image; `PUT` marks, `DELETE` clears. That is the link's only write. Read-only links get `403` for it.

### Photo notes

For a multi-page receipt, use **Add page to Photo N** on the grid, or open an earlier unprocessed photo and choose **Add page**. The grid fits the whole image in each tile. The new photo gets an editable first line such as `Page 2 of Photo 7`. Keep that line and put extra context below it so the next page still points to Photo 7. The grid and agent manifest count individual photos. Ask an agent to enter the receipt once across all its pages.

On a computer, owners and editors can open **Review receipts** from Photos after uploading. It groups pages by those first lines and starts at the first unfinished receipt. Use ↑ and ↓ to browse, or select a receipt from the dropdown in a narrow window. After entering a receipt in the other system, optionally type its reference in **Entered as**. **Done & next** (Enter) appends the reference to the first photo’s note, marks the remaining pages processed, and advances. **Skip** (S) asks for a reason instead. Earlier marks stay intact. To change one, open the individual photo and unmark it.

Each photo has an optional note (`note`, `""` when none, up to 1000 characters) for context that helps whoever processes it, such as "the left one is the gift". The batch notes stay for context about the whole batch. Owners and editors write it on the photo's screen (`PATCH /api/images/:id` with `{"note": "…"}`; an empty string clears it); viewers and agent links read it. Photo notes, and the batch name and notes on **Details**, save on their own shortly after typing stops, when the field loses focus, and when the page is left or hidden; there is no Save button. Each field says *Saving…*, *Saved*, or *Not saved* with a **Retry** button, and unsaved text survives a redraw. `PATCH /api/batches/:id` changes only the fields it is sent, so a name save and a notes save cannot undo each other. Typing can be undone only while its field is focused: once focus leaves the text fields, the app clears the page's undo history, so shaking an iPhone later (to take a photo, say) no longer offers *Undo Typing*. The note is never required, so taking a batch of photos quickly is not slowed down. Agents get it as `note` on each photo in both manifest forms, and the agent instructions tell them to follow it.

### Automatic deletion (retention)

Each user can set, under **Settings**, how long the batches they own are kept: never (the default), or a number of days after the batch's last activity (the presets are 7, 30, 90 and 365; the API accepts 1 to 3650 via `PUT /api/settings` with `{"retentionDays": 30}` or `null`). The setting applies to all of that user's batches, existing and new, so shortening it can make older batches due at once; the UI says how many before saving. Batches shared with you follow their owner's setting.

Every batch shows its deletion date (`deletesAt` in the API) to the owner and the people it is shared with. An hourly cron trigger permanently deletes batches past their date, with all their photos, stored files, shares and agent links, so a batch can outlive its date by up to an hour. There is no warning beyond the date shown on the batch.

Activity is any change to the batch or its photos by the owner, a shared person or an agent link: an upload, a delete or restore, a title, notes or photo note edit, or setting or clearing a processed mark. Viewing the batch, sharing it and managing agent links do not count. Each activity moves the deletion date forward. The time of the last activity is the batch's `updatedAt`; migration `0007_activity_from_marks.sql` moved it forward to the latest processed mark for batches that existed before marks counted, so existing batches start from their latest change, or creation.

### Empty batches

A batch with no photos outside the trash (an incomplete upload counts as a photo) is deleted 14 days after its last photo moved to the trash, or after its creation if it never had one, the same way retention deletes it: with any trashed photos, stored files, shares and agent links. The same hourly job does it, regardless of the owner's retention setting. The API gives the date as `clearsAt` (`null` while the batch has photos). Adding or restoring a photo before then keeps the batch, and moving the last photo to the trash again restarts the 14 days.

The app shows one date on a batch, **Deletes** with whichever of the retention and empty dates comes first. Moving the last photo to the trash asks first and shows the date the batch will then be deleted. Each photo in the trash shows its own date, or the batch's date when that comes first: **Deletes by** while the batch still has photos, since marking them all processed empties the trash sooner, and **Deletes** once it is empty.

### Trash

Deleting an uploaded photo moves it to the batch’s **Trash**. It disappears from viewers’ previews and agent manifests and cannot be marked. Owners and editors can **Restore** it (`POST /api/images/:id/restore`). Selecting the same photo again also restores it.

The trash empties itself: as soon as at least one photo remains and every remaining photo is uploaded and marked processed as done (a skipped photo keeps the trash), the trashed photos and their stored files (original and JPEG) are permanently deleted. Otherwise each trashed photo is permanently deleted, with its stored files, 14 days after it was trashed, even if the batch is not processed; the hourly scheduled job does this, so it can happen up to an hour later. Each trashed photo shows when it will be deleted, and restoring it stops the clock. An incomplete upload counts as unprocessed for 24 hours; after that it shows as **failed** and no longer keeps the trash, the same as a discarded upload (the hourly job purges trash that only a stale upload was holding). Its tile stays, so the photo can be selected again to finish it, or discarded. A batch whose photos are all in the trash keeps them. Clearing a mark afterwards does not bring purged photos back. Incomplete uploads are discarded immediately instead of going to the trash. Deleting the whole batch (owner only) still removes everything at once.

### Scanner files and PDFs

On **Photos**, use **Choose files** or drop images, PDFs or a folder onto the batch. Folder drops include supported files in subfolders, skipping dotfiles and unrelated formats. Single-page PDFs upload immediately.

For a multi-page PDF, keep **One receipt** (the default) or choose **One per page**. Tap a thumbnail to enlarge it. **Split here** starts a receipt at that page; **Join previous** keeps a continuation with the preceding receipt. For example, if only pages 2 and 3 belong together in a four-page scan, choose **One per page**, **Join previous** on page 3, then **Import 3 receipts**. The browser saves confirmed splits with the upload for retries. Re-importing the same PDF preserves existing page notes. **Review receipts** counts receipts; Photos and agents still see individual pages.

PDF.js renders pages locally, one at a time, as JPEGs with a 2048 px long edge. Only those images are uploaded; **Download original** retrieves the page JPEG, so keep the source PDF. The 100 MiB limit applies to each input file. Unlock protected PDFs before importing. Wait for all uploads before handing off: agents see individual pages as they finish. Re-selecting the same PDF in the same batch reuses its pages, including after an interruption. Discarding an unfinished import leaves completed pages in Photos.

### Upload flow

1. The browser hashes each file (SHA-256) and calls `POST /api/batches/:id/uploads` with a `clientId` it generates once per file. The Worker records a **pending** image and returns a presigned R2 PUT URL. The URL is valid for 15 minutes, covers one object key, and signs the `Content-Type`.
2. The browser PUTs the bytes directly to R2 and shows progress.
3. `POST /api/images/:id/complete` checks that the object exists with the declared size and SHA-256 before the image becomes **uploaded**. A mismatched object is deleted.
4. For transient failures, the browser makes up to 4 attempts with backoff, and the user can retry after that. Every retry reuses the `clientId`, so it maps to the same image. Picking the same photo twice (same SHA-256) also maps to the existing image. Neither creates a duplicate.
5. A file shows as done only after step 3 succeeds. A transient failure in the background marks the file **Interrupted** and restarts it when the page is visible again. Agents never see pending images.
6. The browser tries to keep each file in IndexedDB until verification or discard. The same user can resume in that browser under the same `clientId`, one tab at a time. If the backup fails, keep the page open or use **Uploads → Save a copy** before leaving. A camera capture may exist only in that tab, and mobile browsers can close it without warning. If a registered upload has no local copy, select the file again under **Uploads**.
7. Unsupported files (including AVIF and RAW/DNG) stay available for recovery but skip automatic and manual retries. Save the original before discarding it, then export a JPEG and select that copy. The browser and Worker share the same format rules.

In the app each photo is called **Photo N**, where N is its `position` in the batch, the same number agents see in the manifest. The iPhone camera names every capture `image.jpg`, so filenames cannot tell photos apart. The original filename is kept: it is shown on the photo, listed in the manifest, and used for downloads. The app's photo grid lists the newest photo first, so a photo just taken appears right under the capture buttons; the manifest lists photos in upload order, oldest first. A photo with a note shows the note's first line under its name in the grid, cut to fit.

### Agent links

**Create link** shows how many uploaded photos have a ready JPEG, how many still need conversion or failed conversion, and any pending uploads. You can still share immediately. The link follows the live batch, so an agent needs to fetch the manifest again to see uploads that finish later.

Creating a link returns `https://<host>/a/<token>/manifest.json` exactly once. Only a SHA-256 of the token is stored. Anyone holding the link can read that one batch until it expires (1 hour to 30 days) or is revoked. By default a link also lets the holder set and clear the processed mark (and nothing else); untick **Let the agent mark photos processed** when creating it for a fully read-only link. Every request re-checks the link in D1, so revoking it or deleting the batch takes effect immediately. For a long run, the owner can **Extend 7 days** (`PATCH /api/grants/:id` with `{"expiresInHours": 168}`, up to 30 days from now), even after the link expired; the URL stays the same. `expiresInHours` must be a JSON number, and the UI asks before extending, with a warning when the link has expired. An expired link can also be revoked, so it can never be extended again. A revoked link cannot be extended. Image bytes are streamed through the Worker, so R2 URLs are never handed out. Downloads are named `<filename without extension>-<image id>.<ext>` in `Content-Disposition` (UTF-8 in `filename*`, with an ASCII fallback), so photos that share a filename never collide, and the manifest gives the size and SHA-256 of both the original and the JPEG, so an agent copying photos elsewhere can check each one.

```jsonc
{
  "schema": "photo-inbox.manifest.v1",
  "batch": { "id": "bat_…", "title": "Garage donations", "notes": "…" },
  "access": {
    "readOnly": false, "canMarkProcessed": true, "expiresAt": "…", "originalsIncluded": false,
    "markedBy": "agent:grt_…",  // processed.by on marks this link sets
    "label": "Spreadsheet agent"
  },
  "counts": { "total": 2, "processed": 0, "skipped": 0, "unprocessed": 2 },  // whole batch; processed includes skipped, whatever the filters; read in the same transaction as the page
  "imageCount": 2,              // images in this response
  "next": null,                 // URL of the next page with the same filters, or null
  "images": [
    {
      "id": "img_…",            // stable for the life of the batch
      "index": 0,               // upload order
      "position": 1,
      "filename": "IMG_0001.HEIC",
      "uploadedAt": "…",
      "note": "",               // context from people on the batch for this photo, "" when none
      "processed": null,        // or { "at": "…", "by": "bob@fdp.io" | "agent:grt_…", "outcome": "done" | "skipped", "reason": null | "…" }
      "processedUrl": "https://<host>/a/<token>/images/img_…/processed", // null on read-only links
      "original": { "contentType": "image/heic", "bytes": 2481234, "sha256": "…", "url": null },
      "image": {                // agent-friendly JPEG, location metadata removed
        "contentType": "image/jpeg", "maxEdge": 2048, "locationMetadata": "removed",
        "status": "ready", "bytes": 412345, "sha256": "…", // null until the JPEG exists; for a JPEG made before checksums were recorded, until it is next served
        "url": "https://<host>/a/<token>/images/img_….jpg"
      }
    }
  ]
}
```

For large batches, the manifest takes optional query parameters so an agent can fetch only what it still needs: `processed=false` (or `true`), `limit` (1 to 500), and `after=<position>`, and they combine with `compact=1`. With `limit`, follow `next` until it is `null`; `after` is only valid within that one pass. To resume later, fetch `?processed=false` again without `after`, and do the same when `next` is `null` but `counts.unprocessed` is above 0: an upload that completes late or a photo restored from the trash can land behind the cursor, and positions can be reused. Stop once a pass lists no photo the agent has not already handled, since a read-only link, or photos the agent leaves unmarked, keep `counts.unprocessed` above 0. `index` is always the photo's place among all live photos and shifts when photos are removed, so agents should key on `id`.

Add `?compact=1` for a manifest small enough to read into a model's context: each photo lists only `id`, `position`, `filename`, `note` and `processed`, and the URLs are given once as templates (`urls.image`, `urls.original`, `urls.processed`) in which the agent replaces `{id}`. A null template means the link does not allow it. With 300 photos and no photo notes, the compact form is 35 KB instead of 207 KB while nothing is marked, and 59 KB instead of 230 KB once everything is.

Errors an agent should handle: `410 link_expired` / `link_revoked` (the message says marks already set are kept; the owner can extend an expired link, which keeps its URLs, or create a new one), `410 photo_removed` for a photo moved to the trash after the manifest was fetched, or `404` once it is permanently deleted (skip it), and for a JPEG that cannot be made, `422` with `retryable: false` (a missing or oversized original) or `502` with `retryable: true` (a conversion error that may pass on a later try; retry a few times, then skip it).

Creating a link also returns `instructions`, plain text that tells an agent what the link allows and how to work through the batch: read the batch and photo notes, skip photos already marked, download each JPEG, mark it, and what to do on 410. The UI's **Copy agent instructions** button copies it. The same text is served at the link's root, `https://<host>/a/<token>/`, so an agent given only the link can read how to use it.

Originals keep all camera metadata, including GPS location. They are served only when the link was created with **Include originals**.

### iPhone formats (HEIC)

* By default the iPhone camera saves photos as HEIC. Safari can hand a web page either the HEIC or a JPEG converted by iOS, depending on the iOS version, the picker, and the photo's format settings. The app accepts both, plus PNG, WebP, GIF, and TIFF. When the browser reports an empty MIME type, the file extension decides.
* The original bytes are stored unchanged. For agents, the Worker converts each image to JPEG with the Cloudflare Images binding, which accepts HEIC input but cannot output it. Above 20 MiB (up to 100 MiB), the app asks before uploading and makes a second, 2048 px JPEG on the device. The Worker verifies the original separately and converts the smaller copy before publishing the photo. Re-select an older oversized original to fill in a missing preview. If your browser cannot decode the file, export a smaller JPEG and select that instead.
* After conversion, the Worker removes every APP1 (EXIF/XMP), APP3–APP15, and comment segment from the JPEG itself, so the result does not depend on Images' default metadata behaviour.
* The app's photo grid, batch list and Trash show a thumbnail (`GET /api/images/:id/thumbnail`): the agent JPEG scaled to fit 640 px, about a tenth of its size. Only the photo screen loads the full JPEG. A thumbnail is made when its upload completes, or the first time it is asked for when the photo is older than this feature, stored under `thumbnails/` in the bucket, and deleted with the photo. Agents never see it. It is a second Images transformation for each photo. A browser may keep a thumbnail for 7 days (`Cache-Control: private, max-age=604800, immutable`), so a return visit does not download the grid again. A device that already showed a thumbnail can therefore keep showing it for up to 7 days after its user was removed from the batch or the photo was deleted. The full JPEG and the original are never cached.
* **Not yet device-tested:** iPhone and Android uploads, HEIC conversion through the production Images service, and backgrounding behaviour on real devices. The local Worker accepted a HEIC fixture, but the offline Images implementation failed to convert it to JPEG.

## Security model

* **Users:** a Cloudflare Access application protects the hostname. The Worker independently verifies the `Cf-Access-Jwt-Assertion` (RS256, team issuer, application AUD) for `/` and `/api/*`. It fails closed when Access is not configured. The verified email is the user's identity; batch ownership and membership checks in D1 decide what they can see or do. (`ctx.access` is not used because Workers with static assets do not receive it.)
* **Agents:** `/a/*` is bypassed in Access and authorized only by the link token.
* **Storage:** the bucket stays private. Presigned PUTs cover one key, expire after 15 minutes, and require the signed Content-Type. The R2 CORS policy only allows `PUT` from the app origin.
* **Local dev:** `npm run dev` passes `DEV_OWNER_EMAIL`, which is honoured only for requests whose host is `localhost`. Never set it on the deployed Worker.
* **Git:** photos, `.dev.vars`, real manifests, and account IDs stay out of the repo. The D1 database ID is injected at deploy time from a GitHub environment variable.

## Local development

```sh
npm ci
npm run db:migrate:local
npm run dev            # http://localhost:8787, signed in as DEV_OWNER_EMAIL (default dev@localhost); run `DEV_OWNER_EMAIL=bob@example.com npm run dev` to act as another user
npm run check          # typecheck + tests + bundle dry run
```

Without R2 S3 credentials in `.dev.vars`, local uploads go through a localhost-only Worker route instead of a presigned URL. See `.dev.vars.example`.

## One-time Cloudflare and GitHub setup

These steps run with your own credentials. Enter secrets only at the CLI prompts or in the dashboards, never in files or chat.

1. **Create resources** (`npx wrangler login` first):
   ```sh
   npx wrangler r2 bucket create photo-inbox-photos
   npx wrangler d1 create photo-inbox        # note the database_id; do not commit it
   ```
   Leave the bucket's public access and r2.dev URL disabled.
2. **Images:** make sure Images transformations are available on the account (Dashboard → Images). The binding is billed per unique transformation, and each photo uses two: its agent JPEG and its thumbnail.
3. **R2 API token for presigned uploads:** Dashboard → R2 → Manage API tokens → create a token with **Object Read & Write**, limited to `photo-inbox-photos`.
4. **Worker runtime secrets** are stored as secrets on the GitHub `production` environment (step 7) and uploaded by the deploy workflow with `wrangler deploy --secrets-file` on every deploy: `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD` (step 5), `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (step 3).
5. **Cloudflare Access** (Zero Trust → Access → Applications):
   * Create a self-hosted app for `photo-inbox.<subdomain>.workers.dev` with an **Allow** policy for your email. Copy its **AUD tag** into `ACCESS_AUD`.
   * Create a second self-hosted app for the path `photo-inbox.<subdomain>.workers.dev/a/` with a **Bypass → Everyone** policy, so agent links work without a login. The path-specific app takes precedence.
   * Do not use the Worker-level "Protect this Worker" toggle: it covers every path, including `/a/`.
6. **R2 CORS**, so the browser can PUT directly:
   ```sh
   cat > /tmp/cors.json <<'EOF'
   {"rules":[{"allowed":{"origins":["https://photo-inbox.<subdomain>.workers.dev"],"methods":["PUT"],"headers":["Content-Type"]},"exposeHeaders":["ETag"],"maxAgeSeconds":3600}]}
   EOF
   npx wrangler r2 bucket cors set photo-inbox-photos --file /tmp/cors.json
   ```
7. **GitHub** (repository settings):
   * Environments → `production`: set **Deployment branches** to `main` only. Add the secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts Write, D1 Write, Workers R2 Storage Read, Account Settings Read; this account only), `CLOUDFLARE_ACCOUNT_ID`, and the five Worker runtime secrets from step 4, plus the variable `D1_DATABASE_ID`.
   * Branch protection or a ruleset on `main`: require the status check **CI / Typecheck, test, build** (it appears after the first pull request runs).
   * Leave Cloudflare's Workers Builds Git integration disconnected so only GitHub Actions deploys.

## CI/CD

* `.github/workflows/ci.yml` runs on every pull request: typecheck (including `wrangler types --check`), the Workers Vitest suite against local D1/R2, and a `wrangler deploy --dry-run` bundle. It has no secrets, and checkout does not persist credentials, so pull request code, including from forks, cannot reach Cloudflare credentials.
* `.github/workflows/deploy.yml` runs on each push to `main` (and on manual dispatch). It reruns the same checks, then, only if they pass, applies D1 migrations and runs `wrangler deploy`, uploading the Worker runtime secrets from the `production` environment. Deploys are serialized.
