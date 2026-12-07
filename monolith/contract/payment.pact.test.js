import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import pact from "@pact-foundation/pact";

const { PactV3, MatchersV3 } = pact;
const { like, integer, string } = MatchersV3;

const PORT = 8991;
process.env.PAYMENT_SVC_URL = `http://127.0.0.1:${PORT}`;
process.env.KC_MONOLITH_CLIENT_SECRET = "contract-test";

const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) =>
  String(url).includes("/protocol/openid-connect/token")
    ? Promise.resolve(Response.json({ access_token: "test-machine-token", expires_in: 300 }))
    : realFetch(url, opts);

const { createPaymentIntent } = await import("../lib/modules/payments/client.js");

const provider = new PactV3({
  consumer: "monolith",
  provider: "payment",
  port: PORT,
  host: "127.0.0.1",
  dir: path.resolve("pacts"),
  logLevel: "warn",
});

const intent = { order_id: 8001, customer_id: 1, provider_id: 2, amount_cents: 50000 };
const requestHeaders = {
  "Content-Type": "application/json",
  "Idempotency-Key": "booking-8001",
  "X-Request-Id": like("req-1"),
  Authorization: like("Bearer test-machine-token"),
};
const intentBody = (replayed) => ({
  id: integer(1),
  order_id: 8001,
  amount_cents: 50000,
  gateway_ref: string("SIM-PI-0000"),
  status: "requires_payment",
  replayed,
});

test("payment: a new Idempotency-Key opens an intent (201)", async () => {
  provider
    .given("no payment intent exists for order 8001")
    .uponReceiving("a request to open a payment intent")
    .withRequest({ method: "POST", path: "/internal/payment-intents", headers: requestHeaders, body: intent })
    .willRespondWith({ status: 201, headers: { "Content-Type": "application/json" }, body: intentBody(false) });

  await provider.executeTest(async () => {
    const body = await createPaymentIntent(intent, "booking-8001", "req-1");
    assert.equal(body.status, "requires_payment");
    assert.equal(body.replayed, false);
  });
});

test("payment: the same Idempotency-Key again gets the first answer back, replayed", async () => {
  provider
    .given("a payment intent already exists for Idempotency-Key booking-8001")
    .uponReceiving("a retry of the same request")
    .withRequest({ method: "POST", path: "/internal/payment-intents", headers: requestHeaders, body: intent })
    .willRespondWith({ status: 201, headers: { "Content-Type": "application/json" }, body: intentBody(true) });

  await provider.executeTest(async () => {
    const body = await createPaymentIntent(intent, "booking-8001", "req-1");
    assert.equal(body.replayed, true);
  });
});