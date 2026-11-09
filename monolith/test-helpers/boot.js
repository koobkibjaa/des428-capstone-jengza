// Test bootstrap. Each test FILE is its own process under `node --test`, so importing this once at
// the top of a file gives that file an isolated in-memory database.
//
// IMPORTANT: this module sets NODE_ENV/DB_PATH and THEN dynamically imports the DB layer, using
// top-level await. Because it must be the FIRST import in every test file, its env vars are in
// place before any route handler's static graph (config, db) is evaluated. getDb() also resolves
// the path at open time, so :memory: is guaranteed regardless of ESM import ordering.
process.env.NODE_ENV = "test";
process.env.DB_PATH = ":memory:";

const { bootstrapDb } = await import("../lib/db/bootstrap.js");
const { getDb, closeDb } = await import("../lib/db/index.js");

//=============================
const { setPaymentClient, setPaymentEventSender } = await import("../lib/modules/payments/client.js");
setPaymentClient(async (intent) => ({ id: 1, ...intent, status: "requires_payment" }));
setPaymentEventSender(async () => {});
//=============================
// No Keycloak during tests: tokens are signed with a key pair made here, shaped like Keycloak's.
const { generateKeyPairSync } = await import("node:crypto");
const { default: jwt } = await import("jsonwebtoken");
const { setTokenIssuer, addVerificationKey } = await import("../lib/http/keycloak.js");
const { config } = await import("../lib/config.js");
const testKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
addVerificationKey("test-key", testKeys.publicKey);
setTokenIssuer(async ({ uid, role, email }) => ({
  token: jwt.sign(
    { uid, role, email, aud: ["monolith", "notification-svc", "payment-svc"] },
    testKeys.privateKey,
    { algorithm: "RS256", keyid: "test-key", issuer: config.oidcIssuer, expiresIn: 3600 }
  ),
  expiresIn: 3600,
}));
//==============================
export function freshBoot() {
  return bootstrapDb();
}

export { getDb, closeDb };
