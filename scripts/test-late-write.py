"""Area D test: a late write must not leave a live payment intent for a cancelled booking.

    python scripts/test-late-write.py          (from the repository root, with the stack up)

What happens:
  1. Switch on the "slow" fault so the next 5 payment-intent calls are answered 30 s late, far
     past the monolith's 2 s timeout, so EVERY retry times out.
  2. Place a gateway booking. The monolith gives up, cancels the booking (compensation) and
     answers 503.
  3. Wait until the slow calls finish. Payment now does the write it was holding back.
  4. Check both sides: the booking is cancelled, and payment must NOT hold a live intent for it.

Before the fix this test FAILS (that run is your "before" evidence).
After you handle late writes in payment (or accept the gap in the dossier) it should PASS.
Exit code 0 = safe, 1 = gap found, 2 = could not run the test.
"""
import datetime
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

GATEWAY = "http://localhost:3000"
EMAIL, PASSWORD = "nong@example.com", "eDemand-2026!"

# CHECK THESE against your seed data (GET /api/providers, or the unit test's lookups).
PROVIDER_ID = 1      # sparkle@example.com
ADDRESS_ID = 1       # nong's address
SERVICE_ID = 2       # a service that provider offers (the unit test uses 2)

SLOW_CALLS = 5       # must be >= the number of attempts the monolith makes
SLOW_SECONDS = 30    # must be longer than the monolith gives up (all attempts + waits)


def http(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(GATEWAY + path, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, json.loads(res.read() or b"null")
    except urllib.error.HTTPError as err:
        text = err.read()
        try:
            return err.code, json.loads(text)
        except ValueError:
            return err.code, text.decode(errors="replace")


def compose(*args):
    out = subprocess.run(["docker", "compose", *args], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if out.returncode != 0:
        raise SystemExit(f"docker compose {' '.join(args)} failed:\n{out.stderr}")
    return out.stdout.strip()


def weekday_ahead(days):
    d = datetime.date.today() + datetime.timedelta(days=days)
    while d.weekday() >= 5:  # skip Saturday and Sunday
        d += datetime.timedelta(days=1)
    return d.isoformat()


def booking_ids(token):
    status, body = http("GET", "/api/bookings?size=100", token=token)
    if status != 200 or not isinstance(body, list):
        raise SystemExit(f"could not list bookings: {status} {body}")
    return {b["id"]: b.get("status") for b in body}


def main():
    status, body = http("POST", "/api/auth/customer/login", {"email": EMAIL, "password": PASSWORD})
    if status != 200:
        print(f"login failed: {status} {body}")
        return 2
    token = body["token"]

    before = booking_ids(token)

    print(f"1. fault ON: next {SLOW_CALLS} intent calls are answered {SLOW_SECONDS} s late")
    compose("exec", "-T", "payment", "python", "-m", "app.faults", "slow", str(SLOW_CALLS), str(SLOW_SECONDS))
    try:
        print("2. placing a gateway booking (every attempt will time out)...")
        started = time.time()
        status, body = http("POST", "/api/bookings", {
            "provider_id": PROVIDER_ID, "address_id": ADDRESS_ID,
            "service_date": weekday_ahead(10), "starting_time": "13:00",
            "items": [{"service_id": SERVICE_ID, "quantity": 1}], "payment_method": "gateway",
        }, token)
        print(f"   answer: {status} after {time.time() - started:.1f} s (expected 503)")
        if status != 503:
            print("   the booking did not fail, so this run proves nothing (check the ids above).")
            return 2

        after = booking_ids(token)
        new_ids = [i for i in after if i not in before]
        if len(new_ids) != 1:
            print(f"   expected exactly one new booking, found {new_ids}")
            return 2
        order_id = new_ids[0]
        print(f"   booking {order_id} is '{after[order_id]}' (expected cancelled)")

        wait = SLOW_SECONDS + 5
        print(f"3. waiting {wait} s for payment to finish the writes it was holding back...")
        time.sleep(wait)
    finally:
        compose("exec", "-T", "payment", "python", "-m", "app.faults", "reset")
        print("   fault reset")

    booking_status = booking_ids(token).get(order_id)
    row = compose(
        "exec", "-T", "payment-db", "psql", "-U", "app", "-d", "payments", "-tAc",
        f"SELECT to_jsonb(p) FROM payment_intents p WHERE order_id = {order_id}",
    )
    print(f"4. booking {order_id} status in the monolith: {booking_status}")
    print(f"   payment intent for it in payment-db: {row or '(none)'}")

    intent_status = (json.loads(row).get("status") if row else None) or ""
    live_intent = bool(row) and intent_status not in ("cancelled", "canceled", "void", "closed")
    if booking_status == "cancelled" and live_intent:
        print("FAIL: payment holds a live intent for a cancelled booking (late write).")
        return 1
    print("PASS: no live payment intent for the cancelled booking.")
    return 0


if __name__ == "__main__":
    sys.exit(main())