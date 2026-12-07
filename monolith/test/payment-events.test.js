import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";

import * as bookings from "../app/api/bookings/route.js";
import { applyEvent } from "../lib/messaging/consumer.js";

freshBoot();

// P3 / Area C: payment-svc reports payment.succeeded (through RabbitMQ); the monolith marks the
// booking paid exactly once, however many times the event is delivered.
test("payment.succeeded from payment-svc marks the booking paid once", async (t) => {
  const customer = await loginSeededCustomer("nong@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const addressId = getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const placed = await call(bookings.POST, {
    token: customer.token,
    body: {
      provider_id: provider.id, address_id: addressId, service_date: futureWeekday(5),
      starting_time: "10:00", items: [{ service_id: 2, quantity: 1 }], payment_method: "gateway",
    },
  });
  const orderId = placed.body.order.id;
  const event = {
    event_id: "evt-pay-1", type: "payment.succeeded",
    payload: { order_id: orderId, provider_id: provider.id, amount_cents: placed.body.order.total_cents },
  };
  const paidEvents = () =>
    getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'payment.succeeded' AND aggregate_id = ?").get(orderId).n;

  await t.test("first delivery: order paid, one outbox event for the notification", async () => {
    assert.equal(applyEvent(event), true);
    const order = getDb().prepare("SELECT payment_status FROM orders WHERE id = ?").get(orderId);
    assert.equal(order.payment_status, "paid");
    assert.equal(paidEvents(), 1);
  });

  await t.test("a repeated delivery changes nothing", async () => {
    assert.equal(applyEvent(event), false);
    assert.equal(paidEvents(), 1, "no second notification");
  });
});