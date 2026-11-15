export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { z } from "zod";
import { handle } from "#lib/http/handle.js";
import { json } from "#lib/http/respond.js";
import { getAuth } from "#lib/http/auth.js";
import { parse, readJson } from "#lib/http/validate.js";
import { parsePagination, paginationHeaders } from "#lib/http/pagination.js";
import * as booking from "#lib/modules/booking/service.js";
import { createPaymentIntent } from "#lib/modules/payments/client.js";
import { logger } from "#lib/logger.js";
import { requestId } from "#lib/http/requestId.js";
import { AppError, ConflictError } from "#lib/errors.js";


const placeSchema = z.object({
  provider_id: z.coerce.number().int().positive(),
  address_id: z.coerce.number().int().positive().optional(),
  service_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "service_date must be YYYY-MM-DD"),
  starting_time: z.string().regex(/^\d{2}:\d{2}$/, "starting_time must be HH:MM"),
  items: z.array(
    z.object({
      service_id: z.coerce.number().int().positive(),
      quantity: z.coerce.number().int().positive().default(1),
    })
  ).min(1),
  payment_method: z.enum(["cod", "gateway"]),
});

function idempotencyKeyOf(req) {
  const h = req.headers.get("idempotency-key");
  return h && h.trim() ? h.trim() : null;
}

export const POST = handle(async (req) => {

  const auth = getAuth(req, "customer");
  const input = parse(placeSchema, await readJson(req));
  const { statusCode, body } = booking.placeBooking(auth.sub, input, idempotencyKeyOf(req));


  if (input.payment_method === "gateway") {

    const order = body.order;

    // A replayed key whose booking was already cancelled must not come back as a 201.
    if (booking.orderById(order.id)?.status === "cancelled") {
      throw new ConflictError("this booking was cancelled because payment was unavailable; book again with a new Idempotency-Key");

    }

    body.payment_intent = await openIntentOnce(order, auth.sub, requestId(req));
  }
  return json(body, { status: statusCode, headers: { Location: `/api/bookings/${body.order.id}` } });

});

export const GET = handle(async (req) => {
  const auth = getAuth(req, ["customer", "provider"]);
  const sp = new URL(req.url).searchParams;
  const { page, size } = parsePagination(sp);
  const { items, total } = booking.listBookings(auth, {
    status: sp.get("status") || undefined,
    page,
    size,
  });
  return json(items, { headers: paginationHeaders({ total, page }) });
});


const INFLIGHT = Symbol.for("edemand.intent.inflight");
const inflight = (globalThis[INFLIGHT] ??= new Map());


function openIntentOnce(order, customerId, reqId) {

  const running = inflight.get(order.id);

  if (running) return running;
  const flight = createPaymentIntent(

    { order_id: order.id, customer_id: order.customer_id, provider_id: order.provider_id, amount_cents: order.total_cents },

   `order-${order.id}-${order.created_at}`,

    reqId

  )

    .catch((err) => {

      // Compensation: a booking that can never be paid is cancelled, which frees its time slot.

      logger.warn({ orderId: order.id, err: err.message }, "payment-svc failed, cancelling the booking");

      try {

        booking.cancelBooking(order.id, customerId);

      } catch {

        // already cancelled: nothing left to undo

      }

      throw new AppError(503, "payment service unavailable; the booking was cancelled, please try again");

    })

    .finally(() => inflight.delete(order.id));

  inflight.set(order.id, flight);

  return flight;

}



