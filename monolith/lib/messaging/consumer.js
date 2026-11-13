// The monolith's RabbitMQ consumer (Area C). Ported from the areaC branch.
//
// It reads the durable queue "monolith.events", bound to the topic exchange "edemand.events" for the
// event types the monolith needs from other services. Delivery is at least once (a message can
// arrive twice), so every handler claims the event's id in processed_events inside the same
// transaction as its change: a second delivery of the same event changes nothing. A message is
// acked only after that transaction commits; a message that cannot be read at all is rejected into
// the dead-letter queue "monolith.events.dead" instead of being redelivered forever.
import amqp from "amqplib";
import { config } from "../config.js";
import { logger } from "../logger.js";
import * as booking from "../modules/booking/service.js";
import { traceEvent } from "../telemetry.js";

export const EXCHANGE = "edemand.events";
const QUEUE = "monolith.events";
const DEAD_LETTER_EXCHANGE = "monolith.dlx";
const DEAD_LETTER_QUEUE = "monolith.events.dead";
const KEYS = ["payment.succeeded", "payment.failed"];
const CONSUMER = Symbol.for("edemand.consumer");

// One event -> its effect in the monolith. Returns true if applied, false for a duplicate.
// Exported so tests can deliver events without a broker.
export function applyEvent(event) {
  if (event.type === "payment.succeeded") {
    return booking.recordPaymentSucceeded(event.event_id, event.payload).applied;
  }
    if (event.type === "payment.failed") {
    return booking.recordPaymentFailed(event.event_id, event.payload).applied;
  }
  return false; // a type the monolith does not handle
}

async function run() {
  const conn = await amqp.connect(config.rabbitmqUrl);
  conn.on("error", () => {}); // "close" follows and restarts the loop
  conn.on("close", () => {
    logger.warn("consumer: connection closed, reconnecting");
    setTimeout(loop, 2000);
  });
  const channel = await conn.createChannel();
  await channel.assertExchange(EXCHANGE, "topic", { durable: true });
  await channel.assertExchange(DEAD_LETTER_EXCHANGE, "fanout", { durable: true });
  await channel.assertQueue(DEAD_LETTER_QUEUE, { durable: true });
  await channel.bindQueue(DEAD_LETTER_QUEUE, DEAD_LETTER_EXCHANGE, "");
  await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DEAD_LETTER_EXCHANGE });
  for (const key of KEYS) await channel.bindQueue(QUEUE, EXCHANGE, key);
  await channel.prefetch(10);
  await channel.consume(QUEUE, (msg) => {
    if (!msg) return;
    let event;
    try {
      event = JSON.parse(msg.content.toString());
      if (!event.event_id || !event.type || !event.payload) throw new Error("missing field");
    } catch (err) {
      logger.error({ err: err.message }, "consumer: unreadable message dead-lettered");
      channel.reject(msg, false);
      return;
    }
    try {
      const applied = traceEvent(msg, event, () => applyEvent(event));
      logger.info({ eventId: event.event_id, type: event.type }, applied ? "event applied" : "duplicate event skipped");
      channel.ack(msg);
    } catch (err) {
      logger.error({ err: err.message, eventId: event.event_id }, "consumer: event failed, requeued");
      channel.nack(msg, false, true);
    }
  });
  logger.info({ queue: QUEUE }, "consumer started");
}

function loop() {
  run().catch((err) => {
    logger.warn({ err: err.message }, "consumer: broker unreachable, retrying");
    setTimeout(loop, 2000);
  });
}

export function startConsumer() {
  if (globalThis[CONSUMER] || !config.rabbitmqUrl) return;
  globalThis[CONSUMER] = true;
  loop();
}