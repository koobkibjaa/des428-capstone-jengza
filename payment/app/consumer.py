import json, logging, threading, time
import pika
from . import config, db

log = logging.getLogger("payment-service.consumer")
state = {"connected": False}
ROUTING_KEYS = ["booking.completed", "booking.cancelled"]

def _declare(channel):
    channel.exchange_declare(config.EXCHANGE, exchange_type="topic", durable=True)
    channel.exchange_declare(config.DEAD_LETTER_EXCHANGE, exchange_type="fanout", durable=True)
    channel.queue_declare(config.DEAD_LETTER_QUEUE, durable=True)
    channel.queue_bind(config.DEAD_LETTER_QUEUE, config.DEAD_LETTER_EXCHANGE)
    channel.queue_declare(config.QUEUE, durable=True,
                          arguments={"x-dead-letter-exchange": config.DEAD_LETTER_EXCHANGE})
    for key in ROUTING_KEYS:
        channel.queue_bind(config.QUEUE, config.EXCHANGE, routing_key=key)

def _on_message(channel, method, properties, body):
    try:
        event = json.loads(body)
        applied = db.apply_event(event["event_id"], event["type"], event["payload"])
        log.info(json.dumps({"msg": "event applied" if applied else "duplicate event skipped",
                             "event_id": event["event_id"], "type": event["type"]}))
        channel.basic_ack(method.delivery_tag)
    except (ValueError, KeyError, TypeError) as err:
        log.error(json.dumps({"msg": "poison message dead-lettered", "err": str(err)}))
        channel.basic_reject(method.delivery_tag, requeue=False)

def _run():
    while True:
        try:
            conn = pika.BlockingConnection(pika.URLParameters(config.RABBITMQ_URL))
            channel = conn.channel()
            _declare(channel)
            channel.basic_qos(prefetch_count=10)
            channel.basic_consume(config.QUEUE, _on_message)
            state["connected"] = True
            channel.start_consuming()
        except Exception as err:
            log.warning(json.dumps({"msg": "consumer disconnected, retrying", "err": str(err)}))
        state["connected"] = False
        time.sleep(2)

def start():
    threading.Thread(target=_run, name="rabbitmq-consumer", daemon=True).start()