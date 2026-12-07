import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";
import { runRelayOnce } from "../lib/modules/notifications/relay.js";
import { setSender } from "../lib/modules/notifications/client.js";
import { setPaymentEventSender } from "../lib/modules/payments/client.js";

import * as bookings from "../app/api/bookings/route.js";
import * as confirm from "../app/api/bookings/[id]/confirm/route.js";
import * as start from "../app/api/bookings/[id]/start/route.js";
import * as complete from "../app/api/bookings/[id]/complete/route.js";
import * as cancel from "../app/api/bookings/[id]/cancel/route.js";

freshBoot();
setSender(async () => {});

// P4: completed and cancelled bookings reach payment-svc through the outbox relay, once per event.
test("booking events reach payment-svc to settle money", async (t) => {
  const customer = await loginSeededCustomer("nong@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const addressId = getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const place = (time) =>
    call(bookings.POST, {
      token: customer.token,
      body: {
        provider_id: provider.id, address_id: addressId, service_date: futureWeekday(6),
        starting_time: time, items: [{ service_id: 2, quantity: 1 }], payment_method: "gateway",
      },
    });

  const received = new Map(); // event_id -> event, like payment-svc's processed_events
  let failNext = 0;
  setPaymentEventSender(async (event) => {
    if (failNext > 0) {
      failNext -= 1;
      throw new Error("payment-svc unreachable");
    }
    if (!received.has(event.event_id)) received.set(event.event_id, event);
  });
  const ofType = (type) => [...received.values()].filter((e) => e.type === type);

  await t.test("a completed booking is sent once, with its payment method", async () => {
    const placed = await place("09:00");
    const id = String(placed.body.order.id);
    await call(confirm.POST, { token: provider.token, params: { id }, method: "POST" });
    await call(start.POST, { token: provider.token, params: { id }, method: "POST" });
    await call(complete.POST, { token: provider.token, params: { id }, body: { otp: placed.body.otp } });

    failNext = 1;
    await runRelayOnce(); // payment-svc down: nothing lost
    await runRelayOnce();
    await runRelayOnce();
    const done = ofType("booking.completed");
    assert.equal(done.length, 1);
    assert.equal(done[0].payload.payment_method, "gateway");
    assert.equal(done[0].payload.order_id, placed.body.order.id);
  });

  await t.test("a cancelled booking is sent too", async () => {
    const placed = await place("13:00");
    await call(cancel.POST, { token: customer.token, params: { id: String(placed.body.order.id) }, method: "POST" });
    await runRelayOnce();
    const cancelled = ofType("booking.cancelled");
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].payload.refunded, false);
  });
});