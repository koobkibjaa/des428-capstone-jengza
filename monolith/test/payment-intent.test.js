import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";
import { setPaymentClient } from "../lib/modules/payments/client.js";

import * as bookings from "../app/api/bookings/route.js";

freshBoot();

// P1: a gateway booking asks payment-svc for a payment intent; if payment-svc cannot answer, the
// booking is cancelled (compensation) so its time slot is free again.
test("gateway booking opens a payment intent in payment-svc", async (t) => {
  const customer = await loginSeededCustomer("nong@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const addressId = getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const date = futureWeekday(4);
  const place = () =>
    call(bookings.POST, {
      token: customer.token,
      body: {
        provider_id: provider.id, address_id: addressId, service_date: date,
        starting_time: "13:00", items: [{ service_id: 2, quantity: 1 }], payment_method: "gateway",
      },
    });

  await t.test("payment-svc down: 503, and the booking is cancelled", async () => {
    setPaymentClient(async () => {
      throw new Error("payment-svc unreachable");
    });
    const res = await place();
    assert.equal(res.status, 503);
    const last = getDb().prepare("SELECT status FROM orders ORDER BY id DESC LIMIT 1").get();
    assert.equal(last.status, "cancelled", "compensation cancelled the booking");
  });

  await t.test("payment-svc up: 201, one intent asked for, keyed by the order", async () => {
    const asked = [];
    setPaymentClient(async (intent, key) => {
      asked.push({ intent, key });
      return { id: 1, ...intent, status: "requires_payment" };
    });
    const res = await place();
    assert.equal(res.status, 201, "the same slot is free again after the compensation");
    assert.equal(asked.length, 1);
    assert.equal(asked[0].key, `order-${res.body.order.id}-${res.body.order.created_at}`);
    assert.equal(asked[0].intent.amount_cents, res.body.order.total_cents);
  });
});