// Central environment configuration. Every module reads settings from here — nothing else in the
// codebase touches process.env directly (except db/index.js resolving the db path at open time),
// so the whole config surface is grep-able in one file.
const NODE_ENV = process.env.NODE_ENV || "development";

export const config = Object.freeze({
  nodeEnv: NODE_ENV,
  isTest: NODE_ENV === "test",
  port: parseInt(process.env.PORT, 10) || 3000,
  // Keycloak (Area B): our realm, and the secrets of the two clients the monolith uses.
  oidcIssuer: process.env.OIDC_ISSUER || "http://keycloak:8080/realms/edemand",
  kcWebClientSecret: process.env.KC_WEB_CLIENT_SECRET,
  kcMonolithClientSecret: process.env.KC_MONOLITH_CLIENT_SECRET,
  // RabbitMQ (Area C): where domain events between the services travel.
  rabbitmqUrl: process.env.RABBITMQ_URL,
  logLevel: process.env.LOG_LEVEL || (NODE_ENV === "test" ? "silent" : "info"),
  bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS, 10) || 10,
  // First order id after a fresh seed. sqlite_sequence is primed to (firstOrderId - 1) so the next
  // AUTOINCREMENT insert lands here, deterministically, on every boot.
  firstOrderId: 8001,
  // One flat tax rate, snapshotted onto each order_item at booking time (tax-excluded).
  taxPercent: 7.0,
  // Shared secret the mock payment gateway signs its webhook callbacks with.
  webhookSecret: process.env.WEBHOOK_SECRET || "edemand-webhook-secret",
});
