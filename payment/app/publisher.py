import json, logging, threading, time
import pika
from . import config, db

log = logging.getLogger("payment-service.publisher")

def _publish_pass(channel):
    with db.pool.connection() as conn, conn.transaction():
        rows = db.claim_unpublished(conn)
        for row in rows:
            channel.basic_publish(
                exchange=config.EXCHANGE, routing_key=row["type"],
                body=json.dumps({"event_id": row["event_id"], "type": row["type"],
                                 "occurred_at": row["created_at"].isoformat(),
                                 "payload": json.loads(row["payload_json"])}),
                properties=pika.BasicProperties(
                    delivery_mode=2, message_id=row["event_id"], content_type="application/json",
                    headers=json.loads(row["trace_context"]) if row["trace_context"] else None),
                mandatory=False)
        if rows:
            db.mark_published(conn, [r["id"] for r in rows])
    return len(rows)

def _run():
    while True:
        try:
            conn = pika.BlockingConnection(pika.URLParameters(config.RABBITMQ_URL))
            channel = conn.channel()
            channel.exchange_declare(config.EXCHANGE, exchange_type="topic", durable=True)
            channel.confirm_delivery()
            while True:
                if not _publish_pass(channel):
                    time.sleep(1)
        except Exception as err:
            log.warning(json.dumps({"msg": "publisher disconnected, retrying", "err": str(err)}))
            time.sleep(2)

def start():
    threading.Thread(target=_run, name="outbox-publisher", daemon=True).start()