// The outbox relay — the sole consumer of the shared `events` table. Started once from
// instrumentation.js as setInterval(runRelayOnce, 1000); also exported so tests can drain it
// synchronously. Every domain event is claimed exactly once (processed_at) before dispatch, so a
// second pass over the same event is a no-op — the relay is idempotent.
//
// THE rating aggregate is recomputed HERE, driven by the review.created event, never inline in the
// review handler. That is the deliberate eventual-consistency contrast the course teaches.
   import { listUnprocessed, claim, releaseClaim } from "../../db/events.js";
import { logger } from "../../logger.js";
import { sendNotification } from "./client.js";
import { sendPaymentEvent } from "../payments/client.js";
import * as catalogRepository from "../catalog/repository.js";
import * as providersRepository from "../providers/repository.js";

const RELAY = Symbol.for("edemand.relay.interval");

// dispatch() does the monolith's own work for an event (the rating recompute) and returns the
// notifications to hand to notification-svc. It no longer writes any notifications table itself.
function dispatch(event) {
  const payload = JSON.parse(event.payload_json);
  const outgoing = [];
  const notify = (recipientRole, recipientId, type, title, body, orderId = null) => {
    outgoing.push({
      recipient_role: recipientRole, recipient_id: recipientId, type, title, body, order_id: orderId,
    });
  };
  switch (event.type) {
    case "review.created": {
      // Eventual consistency: recompute the service AND provider aggregates from the reviews table.
      catalogRepository.recomputeRatingAggregate(payload.service_id);
      providersRepository.recomputeRatingAggregate(payload.provider_id);
      notify(
        "provider", payload.provider_id, "new_review", "New review",
        `You received a ${payload.rating}-star review on booking #${payload.order_id}.`,
        payload.order_id
      );
      break;
    }
    case "booking.status_changed": {
      // Notify the counterparty of whoever drove the transition.
      const toCustomer = payload.actor_role === "provider";
      const recipientRole = toCustomer ? "customer" : "provider";
      const recipientId = toCustomer ? payload.customer_id : payload.provider_id;
      notify(
        recipientRole, recipientId, "booking_status",
        `Booking ${payload.to}`,
        `Booking #${payload.order_id} is now ${payload.to}.`,
        payload.order_id
      );
      break;
    }

    case "booking.cancelled":
      // No notification of its own (booking.status_changed already tells the other side);
      // payment-svc settles it (see PAYMENT_EVENTS below).
      break;

    case "booking.completed": {
      notify(
        "customer", payload.customer_id, "rating_request", "How did it go?",
        `Booking #${payload.order_id} is complete — leave a review for your provider.`,
        payload.order_id
      );
      break;
    }
    case "bid.accepted": {
      notify(
        "provider", payload.winner_provider_id, "bid_accepted", "Your bid was accepted",
        `Your bid on job #${payload.job_request_id} was accepted — booking #${payload.order_id} created.`,
        payload.order_id
      );
      for (const loserId of payload.loser_provider_ids || []) {
        notify(
          "provider", loserId, "bid_rejected", "Bid not selected",
          `Your bid on job #${payload.job_request_id} was not selected.`,
          null
        );
      }
      break;
    }
    case "provider.approved": {
      notify(
        "provider", payload.provider_id, "provider_approved", "You're approved",
        "Your provider account has been approved. Your services are now visible to customers.",
        null
      );
      break;
    }

    case "payment.succeeded": {
      if (payload.provider_id != null) {
        notify(
          "provider", payload.provider_id, "payment_received", "Payment received",
          `Payment of ${payload.amount_cents} cents was received for booking #${payload.order_id}.`,
          payload.order_id
        );
      }
      break;
    }
    default:
      logger.warn({ type: event.type, id: event.id }, "relay: unknown event type");
  }
    return outgoing;
}

// Events payment-svc needs to settle money: a completed job credits the provider (or records the
// commission owed on cash), a cancelled one cancels the intent or records the refund.
const PAYMENT_EVENTS = new Set(["booking.completed", "booking.cancelled"]);

// Drain up to 100 unprocessed events. Each is claimed (processed_at) before dispatch; a concurrent
// or repeated pass that loses the claim skips the event. If notification-svc cannot be reached the
// claim is released, so the event is retried on the next pass instead of being lost. Each
// notification carries the key "event-<id>-<n>", so a retry never creates a duplicate.
// Returns the number of events processed.
export async function runRelayOnce() {
  const rows = listUnprocessed(100);
  let processed = 0;
  for (const event of rows) {
    if (claim(event.id) === 0) continue; // someone else already claimed it
    try {
      const outgoing = dispatch(event);
      if (PAYMENT_EVENTS.has(event.type)) {
        // event_id is stable for this outbox row, so payment-svc applies it once however often
        // a retry delivers it.
        await sendPaymentEvent({
          event_id: `monolith-event-${event.id}`,
          type: event.type,
          payload: JSON.parse(event.payload_json),
        });
      }
      for (const [i, notification] of outgoing.entries()) {
        await sendNotification(notification, `event-${event.id}-${i}`);
      }
      processed += 1;
    } catch (err) {
      releaseClaim(event.id);
      logger.error({ err: err.message, eventId: event.id }, "relay: delivery failed, will retry");
    }
  }
  return processed;
}

export function startRelay() {
  if (globalThis[RELAY]) return;
  let running = false; // one pass at a time: a slow notification-svc must not start a second pass
  const handle = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runRelayOnce();
    } catch (err) {
      logger.error({ err: err.message }, "relay: pass failed");
    } finally {
      running = false;
    }
  }, 1000); // 1 second
  // Don't keep the process alive solely for the relay.
  if (typeof handle.unref === "function") handle.unref();
  globalThis[RELAY] = handle;
  logger.info("outbox relay started");
}

export function stopRelay() {
  if (globalThis[RELAY]) {
    clearInterval(globalThis[RELAY]);
    globalThis[RELAY] = undefined;
  }
}
