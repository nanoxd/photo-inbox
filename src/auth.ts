import { createRemoteJWKSet, jwtVerify } from "jose";
import { type AppEnv, isLocalHost } from "./util";

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Returns the signed-in user's lowercased email when the request carries a valid
 * Cloudflare Access application token for this app, otherwise null. Fails
 * closed when Access is not configured. The email is the user's identity for
 * per-user data authorization; signing in does not grant access to any batch.
 *
 * Cloudflare Access blocks unauthenticated requests at the edge, but the Worker
 * validates the `Cf-Access-Jwt-Assertion` header too, so a misconfigured Access
 * application or another route to the Worker cannot expose owner data.
 * `ctx.access` is not used because Workers with static assets run behind a router
 * that does not pass it through.
 */
export async function userEmail(request: Request, env: AppEnv): Promise<string | null> {
  if (env.DEV_OWNER_EMAIL && isLocalHost(new URL(request.url))) return env.DEV_OWNER_EMAIL.toLowerCase();

  const token = request.headers.get("cf-access-jwt-assertion");
  const issuer = env.ACCESS_TEAM_DOMAIN?.replace(/\/+$/, "");
  if (!token || !issuer || !env.ACCESS_AUD) return null;

  let jwks = jwksByIssuer.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    jwksByIssuer.set(issuer, jwks);
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
    });
    // Service tokens carry no email and so have no per-user identity; reject them.
    return typeof payload.email === "string" && payload.email.includes("@") ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}
