# Sends payment-service's outbox to RabbitMQ (Area C; ported from the areaC branch).
# A payment.succeeded row is written in the same transaction as the payment (db.handle_webhook);
# this loop publishes it afterwards to the topic exchange "edemand.events", routing key = the event
# type. The broker confirms each message (publisher confirms) before the row is marked published,
# so a broker that is down only delays the event, it never loses it. If a pass fails half way, the
# whole pass is retried: a message may then be published twice, which the consumers' processed_events
# check turns into one effect.
import json
import logging
import threading
import time

import pika

from . import config, db

log = logging.getLogger("payment-service.publisher")


def _publish_pass(channel):
    with db.pool.connection() as conn, conn.transaction():
        rows = db.claim_unpublished(conn, limit=50)
        for row in rows:
            channel.basic_publish(
                exchange=config.EXCHANGE,
                routing_key=row["type"],
                body=json.dumps({
                    "event_id": row["event_id"],
                    "type": row["type"],
                    "occurred_at": row["created_at"].isoformat(),
                    "payload": json.loads(row["payload_json"]),
                }),
                properties=pika.BasicProperties(
                    delivery_mode=2,
                    message_id=row["event_id"],
                    content_type="application/json",
                    headers=json.loads(row["trace_context"]) if row["trace_context"] else None,
                ),
            )  # with confirm_delivery(), this raises if the broker does not accept the message
        if rows:
            db.mark_published(conn, [r["id"] for r in rows])
    return len(rows)


def _loop():
    while True:
        try:
            conn = pika.BlockingConnection(pika.URLParameters(config.RABBITMQ_URL))
            channel = conn.channel()
            channel.exchange_declare(config.EXCHANGE, exchange_type="topic", durable=True)
            channel.confirm_delivery()
            log.info(json.dumps({"msg": "publisher connected", "exchange": config.EXCHANGE}))
            while True:
                if not _publish_pass(channel):
                    conn.sleep(1)  # keeps the connection's heartbeats going while idle
        except Exception as err:  # broker down or restarted: reconnect, unpublished rows stay
            log.warning(json.dumps({"msg": "publisher disconnected, retrying", "err": str(err)}))
            time.sleep(2)


def start():
    threading.Thread(target=_loop, name="outbox-publisher", daemon=True).start()