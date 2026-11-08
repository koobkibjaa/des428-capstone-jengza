import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";
import { runRelayOnce } from "../lib/modules/notifications/relay.js";
import { setSender } from "../lib/modules/notifications/client.js";

import * as bookings from "../app/api/bookings/route.js";
import * as confirm from "../app/api/bookings/[id]/confirm/route.js";
import * as start from "../app/api/bookings/[id]/start/route.js";
import * as complete from "../app/api/bookings/[id]/complete/route.js";
import * as review from "../app/api/bookings/[id]/review/route.js";

freshBoot();

// Stand-in for notification-svc: records what the relay hands over, keyed like the real service
// (one row per Idempotency-Key), and can be told to fail.
const delivered = new Map();
let failNext = 0;
setSender(async (notification, key) => {
  if (failNext > 0) {
    failNext -= 1;
    throw new Error("notification-svc unreachable");
  }
  if (!delivered.has(key)) delivered.set(key, notification);
});
const sentTo = (type, recipientId) =>
  [...delivered.values()].filter((n) => n.type === type && n.recipient_id === recipientId).length;

const SERVICE_ID = 2; // Sofa Shampoo, Sparkle

test("reviews + outbox eventual consistency", async (t) => {
  const customer = await loginSeededCustomer("nong@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const addressId = getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const date = futureWeekday(3);

  let orderId, otp;

  await t.test("a review before completion -> 409", async () => {
    const placed = await call(bookings.POST, {
      token: customer.token,
      body: {
        provider_id: provider.id, address_id: addressId, service_date: date,
        starting_time: "10:00", items: [{ service_id: SERVICE_ID, quantity: 1 }], payment_method: "cod",
      },
    });
    orderId = placed.body.order.id;
    otp = placed.body.otp;
    const early = await call(review.POST, { token: customer.token, params: { id: String(orderId) }, body: { rating: 5 } });
    assert.equal(early.status, 409);
  });

  await t.test("complete then review (201) writes the review + event but the aggregate stays stale", async () => {
    await call(confirm.POST, { token: provider.token, params: { id: String(orderId) }, method: "POST" });
    await call(start.POST, { token: provider.token, params: { id: String(orderId) }, method: "POST" });
    const done = await call(complete.POST, { token: provider.token, params: { id: String(orderId) }, body: { otp } });
    assert.equal(done.status, 200);

    const res = await call(review.POST, { token: customer.token, params: { id: String(orderId) }, body: { rating: 5, comment: "spotless" } });
    assert.equal(res.status, 201);
    assert.equal(res.body.rating, 5);

    const evt = getDb().prepare("SELECT * FROM events WHERE type = 'review.created'").get();
    assert.ok(evt, "review.created outbox event exists");

    const svc = getDb().prepare("SELECT rating_avg, rating_count FROM services WHERE id = ?").get(SERVICE_ID);
    assert.equal(svc.rating_count, 0, "aggregate is STILL stale — recompute happens in the relay, not inline");
    assert.equal(svc.rating_avg, 0);
  });
  await t.test("notification-svc down: the relay keeps the events and delivers nothing", async () => {
    failNext = 1;
    await runRelayOnce();
    const pending = getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE processed_at IS NULL").get().n;
    assert.ok(pending > 0, "the undelivered event went back to unprocessed, not lost");
  });
  await t.test("running the relay recomputes the aggregate and notifies the provider", async () => {
    const processed = await runRelayOnce();
    assert.ok(processed > 0, "relay drained events");

    const svc = getDb().prepare("SELECT rating_avg, rating_count FROM services WHERE id = ?").get(SERVICE_ID);
    assert.equal(svc.rating_count, 1);
    assert.equal(svc.rating_avg, 5);

    const prof = getDb().prepare("SELECT rating_avg, rating_count FROM provider_profiles WHERE provider_id = ?").get(provider.id);
    assert.equal(prof.rating_count, 1, "provider aggregate recomputed too");

    assert.equal(sentTo("new_review", provider.id), 1, "provider got a new_review notification");
  });

  await t.test("a duplicate review -> 409", async () => {
    const dup = await call(review.POST, { token: customer.token, params: { id: String(orderId) }, body: { rating: 3 } });
    assert.equal(dup.status, 409);
  });

  await t.test("the relay is idempotent: a second pass does not double-apply", async () => {
    const before = getDb().prepare("SELECT rating_avg, rating_count FROM services WHERE id = ?").get(SERVICE_ID);
    const processed = await runRelayOnce();
    assert.equal(processed, 0, "no unprocessed events remain");
    const after = getDb().prepare("SELECT rating_avg, rating_count FROM services WHERE id = ?").get(SERVICE_ID);
    assert.deepEqual(after, before, "aggregate unchanged on a second relay pass");
    assert.equal(sentTo("new_review", provider.id), 1, "no duplicate notification");
  });
});
