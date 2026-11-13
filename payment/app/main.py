# payment-service: the Payments & Wallet context, extracted from the bangkok-homeservice monolith.
#
# Public routes (nginx sends them here, at the addresses the monolith used to serve):
#   POST /api/payments/webhook       the payment gateway's callback (shared-secret header)
#   POST /api/payments/simulate      the customer's "Pay now (simulate)" button
#   GET  /api/provider/wallet        a provider's balance, commission owed and transactions
#   GET  /api/customer/transactions  a customer's transactions
# Internal routes (not routed by the gateway; only the monolith's service account may call them):
#   POST /internal/payment-intents             create the intent for a gateway booking
#                                              (Idempotency-Key required; fault switches apply)
#   GET  /internal/payment-intents/{order_id}  read it back for the booking detail
# /faults (GET, POST, POST /reset): the Area D fault switches, in-network only.
import json
import logging
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, PlainTextResponse

from . import config, db, faults, publisher
from .errors import ApiError
from . import config, db, faults, publisher, telemetry   # add telemetry

from .auth import get_auth


          # add this line right after
def require_role(request: Request, role: str) -> int:
    # Same rule as the monolith's getAuth(req, role): right role, else 403. Returns the user id.
    auth = get_auth(request)
    if auth["role"] != role:
        raise ApiError(403, f"this route requires role: {role}")
    return auth["sub"]



def require_service(request: Request):
    # /internal/* is for other services only: the caller needs a Keycloak machine token
    # (client credentials, role "service"), never a user's token. No token -> 401, user token -> 403.
    if get_auth(request)["role"] != config.INTERNAL_ROLE:
        raise ApiError(403, "this route is for services only")

log = logging.getLogger("payment-service")


@asynccontextmanager
async def lifespan(app):
    db.init()
    publisher.start()  # delivers outbox events (payment.succeeded) to the monolith
    yield


app = FastAPI(title="payment-service", lifespan=lifespan)
telemetry.setup(app)

@app.middleware("http")
async def request_id(request: Request, call_next):
    rid = request.headers.get("x-request-id") or str(uuid.uuid4())
    request.state.request_id = rid
    response = await call_next(request)
    response.headers["X-Request-Id"] = rid
    return response


@app.exception_handler(ApiError)
async def api_error(request: Request, err: ApiError):
    rid = request.state.request_id
    log.warning(json.dumps({"msg": "request error", "status": err.status, "err": err.message, "requestId": rid}))
    return JSONResponse({"error": err.message, "requestId": rid}, status_code=err.status)


async def _body(request: Request):
    try:
        body = await request.json()
    except ValueError:
        raise ApiError(400, "invalid JSON body")
    if not isinstance(body, dict):
        raise ApiError(400, "invalid JSON body")
    return body


def _positive_int(value, name):
    if isinstance(value, str) and value.isdigit():
        value = int(value)
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise ApiError(400, f"invalid {name}")
    return value


def _text(body, name):
    value = body.get(name)
    if not isinstance(value, str) or not value:
        raise ApiError(400, f"{name} is required")
    return value


@app.get("/health")
def health():
    return {"status": "ok"}

#===================================
# ---------- internal (inside Docker only; the gateway never routes /internal/* or /faults) ----------

@app.exception_handler(faults.LostReply)
async def lost_reply(request: Request, err: faults.LostReply):
    # Fault switch "lost_reply": the write committed, but the caller gets no proper answer.
    return JSONResponse({"error": "reply lost (fault)", "requestId": request.state.request_id}, status_code=500)


@app.post("/internal/payment-intents")
async def create_payment_intent(request: Request):
    # Called by the monolith while it places a gateway booking. Idempotency-Key is required: a
    # retried call with the same key gets the first answer back instead of a second intent.
    require_service(request)
    key = request.headers.get("idempotency-key")
    if not key:
        raise ApiError(400, "Idempotency-Key header is required")
    body = await _body(request)
    order_id = _positive_int(body.get("order_id"), "order_id")
    customer_id = _positive_int(body.get("customer_id"), "customer_id")
    provider_id = _positive_int(body.get("provider_id"), "provider_id")
    amount_cents = _positive_int(body.get("amount_cents"), "amount_cents")

    await faults.before_write()  # Area D: "slow" and "outage" act here
    status, intent, replayed = await run_in_threadpool(
        db.create_intent, key, order_id, customer_id, provider_id, amount_cents
    )
    faults.after_write()  # Area D: "lost_reply" acts here, after the commit
    return JSONResponse({**intent, "replayed": replayed}, status_code=status)


@app.get("/internal/payment-intents/{order_id}")
def get_payment_intent(order_id: int, request: Request):
    require_service(request)
    intent = db.find_intent_by_order(order_id)
    if intent is None:
        raise ApiError(404, f"no payment intent for order {order_id}")
    return db.public_intent(intent)

@app.post("/internal/events")
async def booking_event(request: Request):
    # The monolith's relay delivers booking.completed / booking.cancelled. db.apply_event records
    # the event_id in processed_events in the same transaction as the money movement, so a
    # repeated delivery is answered 200 but changes nothing.
    require_service(request)
    body = await _body(request)
    event_id = _text(body, "event_id")
    type_ = _text(body, "type")
    payload = body.get("payload")
    if not isinstance(payload, dict):
        raise ApiError(400, "payload is required")
    applied = await run_in_threadpool(db.apply_event, event_id, type_, payload)
    return {"received": True, "applied": applied}

@app.get("/faults")
def faults_status():
    return faults.snapshot()


@app.post("/faults")
async def faults_set(request: Request):
    return faults.configure(await _body(request))


@app.post("/faults/reset")
def faults_reset():
    return faults.reset()

#===============================



# ---------- public ----------

@app.post("/api/payments/webhook")
async def webhook(request: Request):
    # Server-to-server from the payment gateway: authenticated by its shared secret, not a token.
    if request.headers.get("x-webhook-secret") != config.WEBHOOK_SECRET:
        raise ApiError(401, "invalid webhook secret")
    body = await _body(request)
    # On a worker thread, so concurrent callbacks really run in parallel against Postgres; the
    # transaction in db.handle_webhook, not the event loop, is what keeps them apart.
    result = await run_in_threadpool(
        db.handle_webhook, _text(body, "gateway_event_id"), _text(body, "type"), _text(body, "gateway_ref"), body
    )
    return {"received": True, **result}


@app.post("/api/payments/simulate")
async def simulate(request: Request):
    # The mock gateway's "Pay now": mints a gateway event id and drives the same idempotent webhook
    # path, so a double click credits once.
    customer_id = require_role(request, "customer")
    order_id = _positive_int((await _body(request)).get("order_id"), "order_id")
    intent = await run_in_threadpool(db.find_intent_by_order, order_id)
    if intent is None:
        raise ApiError(404, f"booking {order_id} has no gateway payment")
    if intent["customer_id"] != customer_id:  # object-level authorization
        raise ApiError(403, "you are not the customer on this booking")
    payload = {"gateway_event_id": f"SIM-EVT-{uuid.uuid4()}", "type": "payment_intent.succeeded",
               "gateway_ref": intent["gateway_ref"]}
    result = await run_in_threadpool(
        db.handle_webhook, payload["gateway_event_id"], payload["type"], payload["gateway_ref"], payload
    )
    return {"ok": True, **result}


@app.get("/api/provider/wallet")
def provider_wallet(request: Request):
    return db.wallet(require_role(request, "provider"))


@app.get("/api/customer/transactions")
def customer_transactions(request: Request):
    return db.customer_transactions(require_role(request, "customer"))


