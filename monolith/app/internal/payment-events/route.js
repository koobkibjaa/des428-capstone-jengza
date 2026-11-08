export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /internal/payment-events : payment-svc reports what happened to a payment.
// Internal only: the gateway answers 404 for /internal/*, so it is reachable just inside Docker.
import { handle } from "#lib/http/handle.js";
import { json } from "#lib/http/respond.js";
import { readJson } from "#lib/http/validate.js";
import { BadRequestError } from "#lib/errors.js";
import * as booking from "#lib/modules/booking/service.js";

export const POST = handle(async (req) => {
  const event = await readJson(req);
  if (!event || typeof event.type !== "string" || !event.payload) {
    throw new BadRequestError("type and payload are required");
  }
  if (event.type === "payment.succeeded") {
    const orderId = Number(event.payload.order_id);
    if (!Number.isInteger(orderId) || orderId <= 0) throw new BadRequestError("invalid order_id");
    const result = booking.recordPaymentSucceeded({ ...event.payload, order_id: orderId });
    return json({ received: true, ...result });
  }
  return json({ received: true, ignored: true }); // a type the monolith does not need
});