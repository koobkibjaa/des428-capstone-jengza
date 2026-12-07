"""Demo beat 4: find the trace of one booking, and its log lines, from one request id."""
import importlib.util
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

spec = importlib.util.spec_from_file_location("late", "scripts/test-late-write.py")
late = importlib.util.module_from_spec(spec)
spec.loader.exec_module(late)

JAEGER = "http://localhost:16686"


def place_booking(token, request_id):
    for days in range(3, 60):
        date = late.weekday_ahead(days)
        s, b = late.http("GET", f"/api/providers/{late.PROVIDER_ID}/slots?date={date}&duration=90")
        if s == 200 and b.get("slots"):
            break
    body = {"provider_id": late.PROVIDER_ID, "address_id": late.ADDRESS_ID, "service_date": date,
            "starting_time": b["slots"][0], "items": [{"service_id": late.SERVICE_ID, "quantity": 1}],
            "payment_method": "gateway"}
    req = urllib.request.Request(late.GATEWAY + "/api/bookings", data=json.dumps(body).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("X-Request-Id", request_id)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.headers.get("X-Request-Id")
    except urllib.error.HTTPError as err:
        return err.code, err.headers.get("X-Request-Id")


def find_trace(request_id):
    tags = urllib.parse.quote(json.dumps({"request.id": request_id}))
    for _ in range(25):
        try:
            with urllib.request.urlopen(f"{JAEGER}/api/traces?service=monolith&tags={tags}&limit=5", timeout=10) as r:
                data = json.load(r)["data"]
            if data:
                return data[0]
        except urllib.error.URLError:
            pass
        time.sleep(1)
    return None


def main():
    s, b = late.http("POST", "/api/auth/customer/login", {"email": late.EMAIL, "password": late.PASSWORD})
    if s != 200:
        print("login failed", s, b)
        return 2
    request_id = f"beat4-{int(time.time())}"
    status, echoed = place_booking(b["token"], request_id)
    print(f"1. booking placed: HTTP {status}, request id {request_id}, echoed back as {echoed}")

    trace = find_trace(request_id)
    if not trace:
        print("2. FAIL: Jaeger has no trace carrying that request id")
        return 1
    procs = {pid: p["serviceName"] for pid, p in trace["processes"].items()}
    spans = sorted(trace["spans"], key=lambda sp: sp["startTime"])
    services = []
    for sp in spans:
        name = procs[sp["processID"]]
        if name not in services:
            services.append(name)
    print(f"2. trace {trace['traceID']}: {len(spans)} spans, services in order: {' -> '.join(services)}")
    for sp in spans[:15]:
        print(f"     {procs[sp['processID']]:<18} {sp['operationName']:<45} {sp['duration'] / 1000:7.1f} ms")
    print(f"   open it: {JAEGER}/trace/{trace['traceID']}")

    ok = {"monolith", "payment"} <= set(services)
    print("3. log lines with the same request id:")
    for svc in ("monolith", "payment"):
        out = late.compose("logs", "--no-log-prefix", svc)
        lines = [ln for ln in out.splitlines() if request_id in ln]
        print(f"   {svc}: {len(lines)} line(s)")
        for ln in lines[:2]:
            print("     " + ln[:200])
        ok = ok and len(lines) > 0
    print("\nBEAT 4 PASSED" if ok else "\nBEAT 4 FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())