"""Area D demo: each fault switch on POST /internal/payment-intents, and what saves the system.

    python scripts/failure-recovery.py      (from the repository root, with the stack up)
"""
import importlib.util
import sys
import time

spec = importlib.util.spec_from_file_location("late", "scripts/test-late-write.py")
late = importlib.util.module_from_spec(spec)
spec.loader.exec_module(late)
http, compose = late.http, late.compose
results = []


def fault(*args):
    print("   switch:", compose("exec", "-T", "payment", "python", "-m", "app.faults", *args))


def check(name, ok, detail=""):
    results.append(ok)
    print(f"   {'PASS' if ok else 'FAIL'}  {name}  {detail}")


def intents(order_id):
    return compose("exec", "-T", "payment-db", "psql", "-U", "app", "-d", "payments", "-tAc",
                   f"SELECT count(*) || ' intent(s), status=' || coalesce(string_agg(status, ','), '-') "
                   f"FROM payment_intents WHERE order_id = {order_id}")


def book(token):
    for days in range(3, 60):  # first free 90-minute slot, so the demo can be re-run
        date = late.weekday_ahead(days)
        s, b = http("GET", f"/api/providers/{late.PROVIDER_ID}/slots?date={date}&duration=90")
        if s == 200 and b.get("slots"):
            break
    started = time.time()
    status, body = http("POST", "/api/bookings", {
        "provider_id": late.PROVIDER_ID, "address_id": late.ADDRESS_ID, "service_date": date,
        "starting_time": b["slots"][0], "items": [{"service_id": late.SERVICE_ID, "quantity": 1}],
        "payment_method": "gateway"}, token)
    return status, body, time.time() - started


def main():
    s, b = http("POST", "/api/auth/customer/login", {"email": late.EMAIL, "password": late.PASSWORD})
    if s != 200:
        print("login failed", s, b)
        return 2
    token = b["token"]
    fault("reset")
    try:
        print("\n== 1/3 lost reply: payment commits the intent, then the reply is lost")
        fault("lost_reply", "1")
        status, body, secs = book(token)
        check("booking succeeds after a retry", status == 201, f"{status} in {secs:.1f}s")
        if status == 201:
            oid = body["order"]["id"]
            check("the retry got the stored reply (same key)", body["payment_intent"].get("replayed") is True)
            check("exactly one intent", intents(oid).startswith("1 "), intents(oid))

        print("\n== 2/3 slow reply: the first try answers after 5 s, past the 2 s timeout")
        fault("slow", "1")
        status, body, secs = book(token)
        check("booking succeeds on the retry", status == 201, f"{status} in {secs:.1f}s")
        if status == 201:
            oid = body["order"]["id"]
            print("   waiting 6 s for the slow first try to finish its write...")
            time.sleep(6)
            check("still exactly one intent after the late try", intents(oid).startswith("1 "), intents(oid))

        print("\n== 3/3 outage: every call fails for 6 s")
        fault("outage", "3")
        before = late.booking_ids(token)
        status, body, secs = book(token)
        if status == 201:
            oid = body["order"]["id"]
            check("retries outlasted the outage: booking succeeded", True, f"201 in {secs:.1f}s")
            check("exactly one intent", intents(oid).startswith("1 "), intents(oid))
        else:  
            check("outage outlasted our retries: clean 503", status == 503, f"{status} in {secs:.1f}s")
            new = [i for i in late.booking_ids(token) if i not in before]
            if new:
                oid = new[0]
                check("the booking was cancelled (compensation)", late.booking_ids(token)[oid] == "cancelled")
                time.sleep(3)  
                row = intents(oid)
                check("no live intent for it", row.startswith("0 ") or "cancelled" in row, row)
        print("   waiting for the outage to end...")
        time.sleep(4)
        status, _, secs = book(token)
        check("after the outage, booking works again", status == 201, f"{status} in {secs:.1f}s")
    finally:
        fault("reset")

    print("\n== late write: every try times out, the write lands 30 s later")
    results.append(__import__("subprocess").run([sys.executable, "scripts/test-late-write.py"]).returncode == 0)

    print("\nALL PASSED" if all(results) else f"\n{results.count(False)} check(s) FAILED")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())