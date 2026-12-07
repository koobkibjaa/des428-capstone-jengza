"""Area B: the broken object-level authorization flaw in the inherited code, as an attack.

    python scripts/attack-job-idor.py

Somchai (a customer) posts a custom job. Nong (another customer) then asks for it by its id:
    GET /api/jobs/<somchai's job id>   with Nong's token
Before the fix the monolith answered 200 with Somchai's job (title, budget, time window).
After the fix it answers 403 and shows nothing. Exits with code 1 if the job leaks.
"""
import datetime
import json
import sys
import urllib.error
import urllib.request

GATEWAY = "http://localhost:3000"
PASSWORD = "eDemand-2026!"  # the seeded accounts' password (see the README)


def request(method, path, token=None, body=None):
    req = urllib.request.Request(GATEWAY + path, method=method,
                                 data=None if body is None else json.dumps(body).encode())
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read() or b"{}")


def login(email):
    status, body = request("POST", "/api/auth/customer/login", body={"email": email, "password": PASSWORD})
    if status != 200:
        raise SystemExit(f"login {email} failed: {status} {body}")
    return body["token"]


somchai = login("somchai@example.com")
nong = login("nong@example.com")

day = datetime.date.today() + datetime.timedelta(days=5)
_, categories = request("GET", "/api/categories")
status, job = request("POST", "/api/jobs", somchai, {
    "category_id": categories[0]["id"], "title": "Somchai's private job: fix the safe in the bedroom",
    "min_price_cents": 30000, "max_price_cents": 90000,
    "window_start": f"{day} 10:00", "window_end": f"{day} 17:00",
})
if status != 201:
    raise SystemExit(f"could not post Somchai's job: {status} {job}")
print(f"Somchai posted job {job['id']}")

status, body = request("GET", f"/api/jobs/{job['id']}", nong)
print(f"Nong asks for GET /api/jobs/{job['id']} -> {status}")
if status == 200:
    leaked = body["job"]
    print(f"  LEAK: title={leaked['title']!r} budget={leaked['min_price_cents']}-{leaked['max_price_cents']} "
          f"window={leaked['window_start']}..{leaked['window_end']} owner={leaked['customer_id']}")
    sys.exit(1)
print(f"  refused: {body.get('error')}")