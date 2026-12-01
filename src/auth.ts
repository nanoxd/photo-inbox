import { createRemoteJWKSet, jwtVerify } from "jose";
import { type AppEnv, isLocalHost } from "./util";

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Returns the owner's email when the request carries a valid Cloudflare Access
 * application token for this app, otherwise null. Fails closed when Access is
 * not configured.
 *
 * Cloudflare Access blocks unauthenticated requests at the edge, but the Worker
 * validates the `Cf-Access-Jwt-Assertion` header too, so a misconfigured Access
 * application or another route to the Worker cannot expose owner data.
 * `ctx.access` is not used because Workers with static assets run behind a router
 * that does not pass it through.
 */
export async function ownerEmail(request: Request, env: AppEnv): Promise<string | null> {
  if (env.DEV_OWNER_EMAIL && isLocalHost(new URL(request.url))) return env.DEV_OWNER_EMAIL;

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
    const email = typeof payload.email === "string" ? payload.email : undefined;
    // Service tokens carry common_name instead of email.
    const commonName = typeof payload.common_name === "string" ? payload.common_name : undefined;
    return email ?? commonName ?? payload.sub ?? null;
  } catch {
    return null;
  }
}
