import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";

import * as bookings from "../app/api/bookings/route.js";
import { applyEvent } from "../lib/messaging/consumer.js";

freshBoot();

// Area C saga: place booking -> payment intent -> payment fails -> compensate.
// payment-svc reports payment.failed (through RabbitMQ); the monolith cancels the unpaid booking and
// releases its slot, exactly once, however many times the event is delivered.
test("payment.failed cancels the unpaid booking and frees its slot once", async (t) => {
  const customer = await loginSeededCustomer("nong@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const addressId = getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const body = {
    provider_id: provider.id, address_id: addressId, service_date: futureWeekday(5),
    starting_time: "10:00", items: [{ service_id: 2, quantity: 1 }], payment_method: "gateway",
  };
  const placed = await call(bookings.POST, { token: customer.token, body });
  const orderId = placed.body.order.id;
  const holds = () => getDb().prepare("SELECT COUNT(*) AS n FROM slot_holds WHERE order_id = ?").get(orderId).n;
  const cancelEvents = () =>
    getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'booking.cancelled' AND aggregate_id = ?").get(orderId).n;
  assert.ok(holds() > 0, "step 1: the booking holds its slot");

  const event = {
    event_id: "evt-fail-1", type: "payment.failed",
    payload: { order_id: orderId, customer_id: customer.id, provider_id: provider.id, amount_cents: placed.body.order.total_cents },
  };

  await t.test("first delivery: order cancelled, slot released, one cancel event for payment-svc", async () => {
    assert.equal(applyEvent(event), true);
    const order = getDb().prepare("SELECT status, payment_status FROM orders WHERE id = ?").get(orderId);
    assert.equal(order.status, "cancelled");
    assert.equal(order.payment_status, "pending");
    assert.equal(holds(), 0);
    assert.equal(cancelEvents(), 1);
  });

  await t.test("a repeated delivery changes nothing", async () => {
    assert.equal(applyEvent(event), false);
    assert.equal(cancelEvents(), 1);
  });

  await t.test("the freed slot can be booked again", async () => {
    const again = await call(bookings.POST, { token: customer.token, body });
    assert.equal(again.status, 201);
  });

  await t.test("a paid booking is not cancelled by a late payment.failed", async () => {
    const other = await call(bookings.POST, {
      token: customer.token, body: { ...body, starting_time: "14:00" },
    });
    const id = other.body.order.id;
    applyEvent({ event_id: "evt-ok-1", type: "payment.succeeded", payload: { order_id: id, provider_id: provider.id, amount_cents: 1 } });
    assert.equal(applyEvent({ event_id: "evt-fail-2", type: "payment.failed", payload: { order_id: id } }), false);
    assert.equal(getDb().prepare("SELECT status FROM orders WHERE id = ?").get(id).status, "awaiting");
  });
});