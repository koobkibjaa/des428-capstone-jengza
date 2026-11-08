# Sends payment-service's outbox to the monolith. A payment.succeeded row is written in the same
# transaction as the payment (db.handle_webhook); this loop delivers it afterwards, so a monolith
# that is down only delays the event, it never loses it. Area C later swaps this HTTP call for
# RabbitMQ; the outbox stays the same.
import json
import logging
import threading
import time
import urllib.request

from . import config, db

log = logging.getLogger("payment-service.publisher")


def _post(row):
    body = json.dumps({
        "event_id": row["event_id"],
        "type": row["type"],
        "payload": json.loads(row["payload_json"]),
    }).encode()
    req = urllib.request.Request(
        f"{config.MONOLITH_URL}/internal/payment-events", data=body, method="POST",
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=3) as res:  # raises on a 4xx/5xx or a timeout
        res.read()


def publish_once():
    """Deliver what is unpublished, oldest first. Stops at the first failure so order is kept;
    the failed row stays unpublished and is tried again on the next pass."""
    with db.pool.connection() as conn, conn.transaction():
        rows = db.claim_unpublished(conn, limit=50)
        sent = []
        for row in rows:
            try:
                _post(row)
            except Exception as err:  # monolith down, slow or answering an error
                log.warning(json.dumps({"msg": "publish failed, will retry", "event_id": row["event_id"], "err": str(err)}))
                break
            sent.append(row["id"])
        if sent:
            db.mark_published(conn, sent)
    return len(sent)


def _loop():
    while True:
        try:
            publish_once()
        except Exception as err:
            log.warning(json.dumps({"msg": "publisher pass failed", "err": str(err)}))
        time.sleep(1)


def start():
    threading.Thread(target=_loop, name="outbox-publisher", daemon=True).start()