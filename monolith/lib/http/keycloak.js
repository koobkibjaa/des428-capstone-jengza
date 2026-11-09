// Keycloak is the identity provider since Area B. This module is the monolith's only contact with it:
//   - verifyToken(token): check a token Keycloak signed (signature, issuer, audience, expiry), sync.
//   - prepareKeys(token): make sure we hold the public key that signed it (fetches the JWKS once).
//   - issueUserToken(user): log a user in at Keycloak and get their access token.
// Users live in the monolith's database. The first time someone logs in, the monolith creates them
// in Keycloak (with their id and role as attributes, so the token carries "uid" and "role").
import { createPublicKey } from "node:crypto";
import jwt from "jsonwebtoken";
import { config } from "../config.js";

const ISSUER = config.oidcIssuer; // e.g. http://keycloak:8080/realms/edemand
const AUDIENCE = "monolith";
const TOKEN_URL = `${ISSUER}/protocol/openid-connect/token`;
const CERTS_URL = `${ISSUER}/protocol/openid-connect/certs`;
const ADMIN_URL = ISSUER.replace("/realms/", "/admin/realms/");

// ---------- checking tokens ----------

const keys = new Map(); // kid -> public KeyObject

async function loadKeys() {
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`keycloak certs answered ${res.status}`);
  const { keys: jwks } = await res.json();
  for (const jwk of jwks) {
    if (jwk.use === "sig" && jwk.kty === "RSA") keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
  }
}

function kidOf(token) {
  try {
    return jwt.decode(token, { complete: true })?.header?.kid;
  } catch {
    return undefined;
  }
}

// Called before a request is handled: if the token names a key we have not seen (first request, or
// Keycloak rotated its keys), fetch the key set. Never throws; verifyToken reports the problem.
export async function prepareKeys(token) {
  const kid = token && kidOf(token);
  if (!kid || keys.has(kid)) return;
  try {
    await loadKeys();
  } catch {
    // Keycloak unreachable: verifyToken will answer 401 "unknown signing key".
  }
}

// Fetch the keys at boot so the first page load already has them. Retries until Keycloak is up.
export function warmUpKeys() {
  loadKeys().catch(() => setTimeout(warmUpKeys, 2000));
}

// Returns { sub, role, email }; sub is the user's id in our database (the token's "uid" claim).
export function verifyToken(token) {
  const kid = kidOf(token);
  const key = kid && keys.get(kid);
  if (!key) {
    if (kid) prepareKeys(token); // fetch in the background for the next request
    throw new Error("unknown signing key");
  }
  const payload = jwt.verify(token, key, { algorithms: ["RS256"], issuer: ISSUER, audience: AUDIENCE });
  return { sub: payload.uid, role: payload.role, email: payload.email };
}

// ---------- logging users in ----------

let machineToken = null; // the monolith's own token (client credentials), reused until it expires

// Also sent on every call to the services' /internal routes (Area B: every call carries a token).
export async function getMachineToken() {
  if (machineToken && machineToken.expiresAt > Date.now() + 10_000) return machineToken.value;
  const body = await postForm(TOKEN_URL, {
    grant_type: "client_credentials",
    client_id: "monolith",
    client_secret: config.kcMonolithClientSecret,
  });
  machineToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return machineToken.value;
}

async function postForm(url, form) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`keycloak answered ${res.status}: ${body.error_description || body.error || ""}`);
  return body;
}

async function admin(method, path, body) {
  const res = await fetch(`${ADMIN_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await getMachineToken()}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`keycloak admin ${method} ${path} answered ${res.status}`);
  return res.status === 204 || res.status === 201 ? null : res.json();
}

// Make sure Keycloak knows this user with the current password, id and role (the monolith's
// database is reseeded on every boot, so the copy in Keycloak is refreshed at each login).
async function syncUser({ username, uid, role, email, password }) {
  const user = {
    username,
    email,
    emailVerified: true,
    enabled: true,
    attributes: { uid: [String(uid)], role: [role] },
  };
  const credential = { type: "password", value: password, temporary: false };
  const found = await admin("GET", `/users?username=${encodeURIComponent(username)}&exact=true`);
  if (found.length === 0) {
    await admin("POST", "/users", { ...user, credentials: [credential] });
  } else {
    await admin("PUT", `/users/${found[0].id}`, user);
    await admin("PUT", `/users/${found[0].id}/reset-password`, credential);
  }
}

async function keycloakLogin(user) {
  await syncUser(user);
  const body = await postForm(TOKEN_URL, {
    grant_type: "password",
    client_id: "edemand-web",
    client_secret: config.kcWebClientSecret,
    username: user.username,
    password: user.password,
  });
  return { token: body.access_token, expiresIn: body.expires_in };
}

let issuer = keycloakLogin;

// user = { username, uid, role, email, password } -> { token, expiresIn (seconds) }
export function issueUserToken(user) {
  return issuer(user);
}

// Tests run without Keycloak: they sign tokens with their own key pair and register its public key.
export function setTokenIssuer(fn) {
  issuer = fn ?? keycloakLogin;
}
export function addVerificationKey(kid, publicKey) {
  keys.set(kid, publicKey);
}