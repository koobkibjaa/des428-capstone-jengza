import amqp from "amqplib";
import { getDb } from "../db/index.js";
import { insertEvent } from "../db/events.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import * as bookingRepository from "../modules/booking/repository.js";

const EXCHANGE = "edemand.events", QUEUE = "monolith.events";
const DEAD_LETTER_EXCHANGE = "monolith.dlx", DEAD_LETTER_QUEUE = "monolith.events.dead";
const KEYS = ["payment.succeeded", "payment.failed"];
const CONSUMER = Symbol.for("edemand.consumer");

export function applyEvent(event) {
  const run = getDb().transaction(() => {
    const claimed = getDb()
      .prepare("INSERT OR IGNORE INTO processed_events (event_id, type) VALUES (?, ?)")
      .run(event.event_id, event.type).changes;
    if (claimed === 0) return false; // duplicate delivery: do nothing

    const p = event.payload;
    if (event.type === "payment.succeeded") {
      bookingRepository.markPaid(p.order_id);
    } else if (event.type === "payment.failed") {
      // compensating action: undo placeBooking if the booking is still open
      const order = bookingRepository.findOrderById(p.order_id);
      if (order && order.payment_status !== "paid" &&
          bookingRepository.cancelAtomic(order.id, order.customer_id) > 0) {
        bookingRepository.deleteSlotHoldsForOrder(order.id);
        insertEvent("booking.status_changed", "order", order.id, {
          order_id: order.id, from: order.status, to: "cancelled",
          customer_id: order.customer_id, provider_id: order.provider_id, actor_role: "customer",
        });
      }
    }
    return true;
  });
  return run.immediate();
}

async function run() {
  const conn = await amqp.connect(config.rabbitmqUrl);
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
      logger.error({ err: err.message }, "poison message dead-lettered");
      return channel.reject(msg, false);
    }
    try {
      const applied = applyEvent(event);
      logger.info({ event_id: event.event_id, type: event.type }, applied ? "event applied" : "duplicate event skipped");
      channel.ack(msg);
    } catch (err) {
      logger.error({ err: err.message }, "event failed, requeued");
      channel.nack(msg, false, true);
    }
  });
  conn.on("close", () => { globalThis[CONSUMER] = undefined; });
  logger.info("monolith consumer started");
}

export function startConsumer() {
  if (globalThis[CONSUMER] || !config.rabbitmqUrl) return;
  globalThis[CONSUMER] = true;
  const loop = () => run().catch((err) => {
    logger.warn({ err: err.message }, "consumer: connect failed, retrying in 2s");
    globalThis[CONSUMER] = undefined;
    setTimeout(() => { globalThis[CONSUMER] = true; loop(); }, 2000).unref?.();
  });
  loop();
}