import { Hono } from "hono";
import { agent } from "./agent";
import { userEmail } from "./auth";
import { api, clearEmptyBatches, deleteExpiredBatches, purgeExpiredTrash, purgeTrashIfProcessed } from "./api";
import type { AppEnv } from "./util";

const app = new Hono<{ Bindings: AppEnv; Variables: { user: string } }>();

// Agent links: authorized only by the token in the path, never by Access.
app.route("/a", agent);

app.get("/healthz", (c) => c.json({ ok: true }));

// The app moved to APP_ORIGIN. workers.dev still serves agent links (above), so
// links handed out there keep working; everything else is sent to the new host.
// 307 keeps the method and is not cached, so the move can be undone.
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (!url.hostname.endsWith(".workers.dev")) return next();
  return c.redirect(c.env.APP_ORIGIN + url.pathname + url.search, 307);
});

// Everything else, the owner API and the static UI, requires a valid Access token.
// Signing in only identifies the user; each API route then checks batch ownership
// or membership in D1.
app.use("*", async (c, next) => {
  const email = await userEmail(c.req.raw, c.env);
  if (!email) {
    const isApi = new URL(c.req.url).pathname.startsWith("/api/");
    return isApi ? c.json({ error: "unauthorized" }, 401) : c.text("Unauthorized: sign in through Cloudflare Access.", 401);
  }
  c.set("user", email);
  await next();
  c.res.headers.set("X-Content-Type-Options", "nosniff");
  c.res.headers.set("Referrer-Policy", "no-referrer");
  c.res.headers.set("X-Frame-Options", "DENY");
});

app.route("/api", api);
app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
// Copy so the security headers above can be set; asset responses have immutable headers.
app.all("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  return new Response(res.body, res);
});

export default {
  fetch: app.fetch,
  // Hourly cron trigger (wrangler.jsonc): enforce each owner's retention period,
  // permanently delete photos that have been in the trash too long, and clear
  // batches that have been empty too long.
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      deleteExpiredBatches(env).then((ids) => {
        if (ids.length) console.log(`retention: deleted ${ids.length} batch(es)`, ids);
      }),
    );
    ctx.waitUntil(
      purgeExpiredTrash(env).then((ids) => {
        if (ids.length) console.log(`trash: permanently deleted ${ids.length} photo(s)`, ids);
      }),
    );
    // An incomplete upload that turned stale may no longer keep a processed batch's trash.
    ctx.waitUntil(
      purgeTrashIfProcessed(env, null).then((n) => {
        if (n) console.log(`trash: purged ${n} photo(s) from processed batches`);
      }),
    );
    ctx.waitUntil(
      clearEmptyBatches(env).then((ids) => {
        if (ids.length) console.log(`empty: cleared ${ids.length} batch(es)`, ids);
      }),
    );
  },
} satisfies ExportedHandler<AppEnv>;
