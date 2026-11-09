// Token verification + role gates for route handlers. Tokens are issued by Keycloak (Area B) and
// checked in keycloak.js; getAuth returns { sub, role, email } with role ∈ {customer, provider, admin}
// and sub = the user's id in our database. The token can arrive two ways:
//   - Authorization: Bearer <jwt>   (API clients + the test suite)
//   - Cookie: edemand_token=<jwt>    (the browser UI, set httpOnly by the login handlers)
import { verifyToken, prepareKeys } from "./keycloak.js";
import { UnauthorizedError, ForbiddenError } from "../errors.js";

export function readToken(req) {
  const header = req.headers.get("authorization");
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  // NextRequest exposes parsed cookies; a plain Request (tests) does not, so fall back to the
  // raw Cookie header.
  const cookieVal = req.cookies?.get?.("edemand_token")?.value;
  if (cookieVal) return cookieVal;
  const raw = req.headers.get("cookie");
  if (raw) {
    const m = raw.match(/(?:^|;\s*)edemand_token=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

// handle() calls this before every route handler, so getAuth (synchronous) has Keycloak's key.
export function prepareAuth(req) {
  return prepareKeys(readToken(req));
}

// Authenticates AND (optionally) authorizes in one step. `roles` may be a single role string or an
// array; omit it for "any authenticated user". Returns the JWT payload { sub, role, email }.
export function getAuth(req, roles) {
  const token = readToken(req);
  if (!token) throw new UnauthorizedError("missing bearer token");

  let payload;
  try {
    payload = verifyToken(token);
  } catch (err) {
    throw new UnauthorizedError(`invalid token: ${err.message}`);
  }

  if (roles) {
    const allowed = Array.isArray(roles) ? roles : [roles];
    if (!allowed.includes(payload.role)) {
      throw new ForbiddenError(`this route requires role: ${allowed.join(" or ")}`);
    }
  }
  return payload;
}

const COOKIE = "edemand_token";

// The httpOnly session cookie the browser UI carries. API clients ignore it and use Bearer; both
// verify the same token. The cookie lives exactly as long as the Keycloak token inside it.
export function tokenCookie(token, maxAgeSeconds) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}
