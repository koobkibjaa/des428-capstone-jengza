import amqp from "amqplib";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { listUnpublished, markPublished } from "../db/events.js";

export const EXCHANGE = "edemand.events";
const PUBLISHER = Symbol.for("edemand.publisher");

async function connect() {
  const conn = await amqp.connect(config.rabbitmqUrl);
  const channel = await conn.createConfirmChannel();
  await channel.assertExchange(EXCHANGE, "topic", { durable: true });
  conn.on("close", () => { globalThis[PUBLISHER].channel = null; });
  conn.on("error", () => {});
  return channel;
}

async function publishPass(state) {
  if (!state.channel) state.channel = await connect();
  for (const row of listUnpublished(100)) {
    const body = Buffer.from(JSON.stringify({
      event_id: row.event_id, type: row.type, occurred_at: row.created_at,
      payload: JSON.parse(row.payload_json),
    }));
    await new Promise((resolve, reject) => {
      state.channel.publish(EXCHANGE, row.type, body,
        { persistent: true, messageId: row.event_id, contentType: "application/json" },
        (err) => (err ? reject(err) : resolve()));
    });
    markPublished(row.id); // only after the broker confirmed
  }
}

export function startPublisher() {
  if (globalThis[PUBLISHER] || !config.rabbitmqUrl) return;
  const state = { channel: null, busy: false };
  state.timer = setInterval(async () => {
    if (state.busy) return;
    state.busy = true;
    try { await publishPass(state); }
    catch (err) { logger.warn({ err: err.message }, "publisher: pass failed, will retry"); state.channel = null; }
    finally { state.busy = false; }
  }, 1000);
  if (typeof state.timer.unref === "function") state.timer.unref();
  globalThis[PUBLISHER] = state;
  logger.info("outbox publisher started");
}