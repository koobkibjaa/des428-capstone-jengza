import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import pact from "@pact-foundation/pact";

const { PactV3, MatchersV3 } = pact;
const { like, integer } = MatchersV3;

const PORT = 8992;
process.env.NOTIFICATION_SVC_URL = `http://127.0.0.1:${PORT}`;
process.env.KC_MONOLITH_CLIENT_SECRET = "contract-test";

const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) =>
  String(url).includes("/protocol/openid-connect/token")
    ? Promise.resolve(Response.json({ access_token: "test-machine-token", expires_in: 300 }))
    : realFetch(url, opts);

const { sendNotification } = await import("../lib/modules/notifications/client.js");

const provider = new PactV3({
  consumer: "monolith",
  provider: "notification-svc",
  port: PORT,
  host: "127.0.0.1",
  dir: path.resolve("pacts"),
  logLevel: "warn",
});

const notification = {
  recipient_role: "customer",
  recipient_id: 1,
  type: "booking.status_changed",
  title: "Booking confirmed",
  body: "Your booking 8001 is confirmed.",
  order_id: 8001,
};
const requestHeaders = {
  "Content-Type": "application/json",
  "Idempotency-Key": "event-1-0",
  Authorization: like("Bearer test-machine-token"),
};

test("notification-svc: a new Idempotency-Key saves the notification (201)", async () => {
  provider
    .given("no notification exists for Idempotency-Key event-1-0")
    .uponReceiving("a request to save a notification")
    .withRequest({ method: "POST", path: "/internal/notifications", headers: requestHeaders, body: notification })
    .willRespondWith({ status: 201, headers: { "Content-Type": "application/json" }, body: { id: integer(1) } });

  await provider.executeTest(async () => {
    await assert.doesNotReject(sendNotification(notification, "event-1-0"));
  });
});

test("notification-svc: the same Idempotency-Key again is answered 200, nothing new saved", async () => {
  provider
    .given("a notification already exists for Idempotency-Key event-1-0")
    .uponReceiving("a retry of the same notification")
    .withRequest({ method: "POST", path: "/internal/notifications", headers: requestHeaders, body: notification })
    .willRespondWith({ status: 200, headers: { "Content-Type": "application/json" }, body: { duplicate: true } });

  await provider.executeTest(async () => {
    await assert.doesNotReject(sendNotification(notification, "event-1-0"));
  });
});