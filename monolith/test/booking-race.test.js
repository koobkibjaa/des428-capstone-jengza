// Area D race: N identical POST /api/bookings (same Idempotency-Key) at the same moment, while
// payment-svc fails for the first caller only. Every caller must get the same answer, there must be
// exactly one booking, and a later retry of a cancelled booking must not get a stale 201.
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshBoot, getDb } from "../test-helpers/boot.js";
import { call } from "../test-helpers/call.js";
import { registerCustomer, futureWeekday } from "../test-helpers/auth.js";
import { setPaymentClient } from "../lib/modules/payments/client.js";
import * as bookings from "../app/api/bookings/route.js";

freshBoot();

const N = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("identical concurrent gateway bookings get one consistent outcome", async (t) => {
  const customer = await registerCustomer();
  const providerId = getDb().prepare("SELECT provider_id FROM services WHERE id = 2").get().provider_id;
  const body = {
    provider_id: providerId, service_date: futureWeekday(5), starting_time: "10:00",
    items: [{ service_id: 2, quantity: 1 }], payment_method: "gateway",
  };
  const fire = () => call(bookings.POST, { token: customer.token, body, headers: { "idempotency-key": "race-1" } });

  await t.test(`${N} requests at once, payment-svc fails for the first caller`, async () => {
    let calls = 0;
    setPaymentClient(async (intent) => {
      calls += 1;
      if (calls === 1) {
        await sleep(50);
        throw new Error("payment-svc timed out");
      }
      return { id: 1, ...intent, status: "requires_payment" };
    });

    const results = await Promise.all(Array.from({ length: N }, fire));
    const statuses = results.map((r) => r.status);
    const orders = getDb().prepare("SELECT id, status FROM orders WHERE customer_id = ?").all(customer.id);

    assert.equal(orders.length, 1, "exactly one booking");
    assert.equal(new Set(statuses).size, 1, `every caller gets the same answer, got ${statuses.join(",")}`);
    if (statuses[0] === 201) assert.notEqual(orders[0].status, "cancelled", "a 201 must not point at a cancelled booking");
    else assert.equal(orders[0].status, "cancelled");
    assert.equal(calls, 1, "payment-svc was asked once, not once per request");
  });

  await t.test("a later retry with the same key does not get a stale 201", async () => {
    setPaymentClient(async (intent) => ({ id: 1, ...intent, status: "requires_payment" }));
    const res = await fire();
    assert.equal(res.status, 409);
  });
});