import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { loginSeededCustomer, loginSeededProvider, futureWeekday } from "../test-helpers/auth.js";
import * as bookings from "../app/api/bookings/route.js";

freshBoot();

const SERVICE_ID = 2; // Sofa Shampoo, Sparkle

test("outbox: the event commits or rolls back together with the booking", async (t) => {
  const nong = await loginSeededCustomer("nong@example.com");
  const somchai = await loginSeededCustomer("somchai@example.com");
  const provider = await loginSeededProvider("sparkle@example.com");
  const date = futureWeekday(3);
  const addressOf = (customer) =>
    getDb().prepare("SELECT id FROM addresses WHERE customer_id = ? LIMIT 1").get(customer.id).id;
  const place = (customer) =>
    call(bookings.POST, {
      token: customer.token,
      body: {
        provider_id: provider.id, address_id: addressOf(customer), service_date: date,
        starting_time: "11:00", items: [{ service_id: SERVICE_ID, quantity: 1 }], payment_method: "cod",
      },
    });
  const eventsFor = (orderId) =>
    getDb().prepare("SELECT * FROM events WHERE aggregate_type = 'order' AND aggregate_id = ?").all(orderId);

  await t.test("a successful booking leaves exactly one event in the outbox", async () => {
    const res = await place(nong);
    assert.equal(res.status, 201);
    const rows = eventsFor(res.body.order.id);
    assert.equal(rows.length, 1, "one event for the new booking");
    assert.equal(rows[0].type, "booking.status_changed");
  });

  await t.test("a booking that fails (slot already taken -> 409) leaves NO event behind", async () => {
    const before = getDb().prepare("SELECT COUNT(*) AS n FROM events").get().n;
    const nextOrderId = getDb().prepare("SELECT MAX(id) AS m FROM orders").get().m + 1;
    const res = await place(somchai); // same provider, date and time as the first booking
    assert.equal(res.status, 409);
    assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM events").get().n, before, "no event written");
    assert.equal(eventsFor(nextOrderId).length, 0);
    assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM orders WHERE id = ?").get(nextOrderId).n, 0, "and no order");
  });
});