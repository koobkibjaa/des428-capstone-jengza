"""Demo beat 1: the happy path, end to end, through the gateway.

    python scripts/beat1-happy-path.py      (from the repository root, with the stack up)

One booking goes all the way through every seam we built:
  1. Nong (customer) books a cleaning and chooses to pay online       -> monolith asks payment-svc for an intent (HTTP, sync)
  2. Nong pays (the mock gateway's "Pay now")                          -> payment-svc records the charge
  3. payment.succeeded goes outbox -> RabbitMQ -> monolith             -> the booking becomes "paid"
  4. Sparkle (provider) confirms, starts and completes it with the OTP -> monolith writes booking.completed
  5. booking.completed goes outbox relay -> payment-svc                -> the provider's earnings are credited
  6. Both sides get their notifications                                 -> notification-svc
Exits with 0 only if every step gives the expected answer.
"""
import datetime
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

GATEWAY = "http://localhost:3000"
PASSWORD = "eDemand-2026!"           # the seeded accounts' password (see the README)
CUSTOMER = "nong@example.com"
PROVIDER = "sparkle@example.com"
PROVIDER_ID, ADDRESS_ID, SERVICE_ID = 1, 1, 2   # same seed ids as scripts/test-late-write.py
WAIT_SECONDS = 20                     # how long to wait for an asynchronous step

results = []


def http(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(GATEWAY + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, json.loads(res.read() or b"null")
    except urllib.error.HTTPError as err:
        text = err.read()
        try:
            return err.code, json.loads(text)
        except ValueError:
            return err.code, text.decode(errors="replace")


def payment_db(sql):
    out = subprocess.run(["docker", "compose", "exec", "-T", "payment-db", "psql", "-U", "app",
                          "-d", "payments", "-tAc", sql], capture_output=True, text=True)
    return out.stdout.strip()


def check(name, ok, detail=""):
    results.append(ok)
    print(f"   {'PASS' if ok else 'FAIL'}  {name}  {detail}")
    return ok


def wait_for(what, fn):
    """Ask fn() once a second until it returns something truthy (async steps take a moment)."""
    started = time.time()
    while time.time() - started < WAIT_SECONDS:
        value = fn()
        if value:
            return value, time.time() - started
        time.sleep(1)
    return None, time.time() - started


def login(role, email):
    status, body = http("POST", f"/api/auth/{role}/login", {"email": email, "password": PASSWORD})
    if status != 200:
        raise SystemExit(f"login {email} failed: {status} {body}")
    return body["token"]


def free_slot():
    for days in range(3, 90):  # first free 90-minute weekday slot, so the demo can be re-run
        d = datetime.date.today() + datetime.timedelta(days=days)
        if d.weekday() >= 5:
            continue
        s, b = http("GET", f"/api/providers/{PROVIDER_ID}/slots?date={d}&duration=90")
        if s == 200 and b.get("slots"):
            return d.isoformat(), b["slots"][0]
    raise SystemExit("no free slot found in the next 90 days")


def booking(order_id, token):
    s, b = http("GET", f"/api/bookings/{order_id}", token=token)
    if s != 200 or not isinstance(b, dict):
        return {}
    return b.get("order", b)


def notifications(token, order_id):
    s, b = http("GET", "/api/notifications", token=token)
    return [n for n in b if n.get("order_id") == order_id] if s == 200 and isinstance(b, list) else []


def main():
    nong = login("customer", CUSTOMER)
    sparkle = login("provider", PROVIDER)

    print("== 1/6 Nong books a service and pays online (monolith -> payment-svc, HTTP)")
    date, start = free_slot()
    status, body = http("POST", "/api/bookings", {
        "provider_id": PROVIDER_ID, "address_id": ADDRESS_ID, "service_date": date,
        "starting_time": start, "items": [{"service_id": SERVICE_ID, "quantity": 1}],
        "payment_method": "gateway"}, nong)
    if not check("booking placed", status == 201, f"{status}"):
        print("  ", body)
        return 1
    order = body["order"]
    order_id, otp, total = order["id"], body.get("otp"), order["total_cents"]
    print(f"   booking #{order_id} on {date} {start}, total {total} cents, payment_status={order['payment_status']}")
    intent = payment_db(f"SELECT status FROM payment_intents WHERE order_id = {order_id}")
    check("payment-svc holds one intent waiting for payment", intent == "requires_payment", intent)

    print("\n== 2/6 Nong presses Pay now (mock gateway -> payment-svc)")
    status, body = http("POST", "/api/payments/simulate", {"order_id": order_id}, nong)
    check("payment accepted", status == 200 and body.get("settled") is True, f"{status} {body}")

    print("\n== 3/6 payment.succeeded: payment-svc outbox -> RabbitMQ -> monolith consumer")
    paid, secs = wait_for("paid", lambda: booking(order_id, nong).get("payment_status") == "paid")
    check("the monolith marked the booking paid", bool(paid), f"after {secs:.1f} s")

    print("\n== 4/6 Sparkle confirms, starts and completes the job with Nong's OTP")
    for step, extra in (("confirm", None), ("start", None), ("complete", {"otp": otp})):
        status, body = http("POST", f"/api/bookings/{order_id}/{step}", extra or {}, sparkle)
        check(f"{step}", status == 200, f"{status} -> status={body.get('status') if isinstance(body, dict) else body}")

    print("\n== 5/6 booking.completed: monolith outbox relay -> payment-svc settles the money")
    sql = (f"SELECT string_agg(kind || '=' || amount_cents, ', ' ORDER BY id) "
           f"FROM transactions WHERE order_id = {order_id}")
    money, secs = wait_for("payout", lambda: (lambda r: r if "payout_credit" in r else None)(payment_db(sql)))
    check("charge and provider payout recorded once each", bool(money) and money.count("charge") == 1
          and money.count("payout_credit") == 1, f"{money or payment_db(sql)} (after {secs:.1f} s)")

    print("\n== 6/6 notifications (relay -> notification-svc)")
    got, secs = wait_for("provider", lambda: {n["type"] for n in notifications(sparkle, order_id)} >= {"payment_received"})
    check("Sparkle was told the payment arrived", bool(got),
          str(sorted({n["type"] for n in notifications(sparkle, order_id)})))
    got, secs = wait_for("customer", lambda: {n["type"] for n in notifications(nong, order_id)} >= {"rating_request"})
    check("Nong was told the job is done (and asked for a review)", bool(got),
          str(sorted({n["type"] for n in notifications(nong, order_id)})))

    print("\nALL PASSED" if all(results) else f"\n{results.count(False)} check(s) FAILED")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
