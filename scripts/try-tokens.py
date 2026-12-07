"""Area B check: send different tokens through the gateway and print what each service answers.

    python scripts/try-tokens.py                      (logs in as customer-1 / eDemand-2026!)
    python scripts/try-tokens.py <username> <password>

The user must have logged in on the website once, so that Keycloak knows them.
Reads the client secrets from .env, so run it from the repository root.
Exits with code 1 if any answer is not the expected one.
"""
import base64
import hashlib
import hmac
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

GATEWAY = "http://localhost:3000"
TOKEN_URL = "http://localhost:8081/realms/edemand/protocol/openid-connect/token"
USERNAME = sys.argv[1] if len(sys.argv) >= 3 else "customer-1"
PASSWORD = sys.argv[2] if len(sys.argv) >= 3 else "eDemand-2026!"


def env(name):
    with open(".env", encoding="utf-8") as f:
        for line in f:
            if line.strip().startswith(name + "="):
                return line.strip().split("=", 1)[1]
    raise SystemExit(f"{name} is missing from .env")


def keycloak_token(form):
    req = urllib.request.Request(TOKEN_URL, data=urllib.parse.urlencode(form).encode())
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return json.load(res)["access_token"]
    except urllib.error.HTTPError as err:
        raise SystemExit(f"Keycloak refused {form['client_id']}: {err.read().decode()} "
                         f"(has {USERNAME} logged in on the website once?)")


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def forge(token):
    # Change what the token says (pretend to be customer 2) but keep Keycloak's signature.
    header, payload, signature = token.split(".")
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    claims["uid"] = 2
    return f"{header}.{b64(json.dumps(claims).encode())}.{signature}"


def old_style_token():
    # The kind of token the monolith signed itself before Area B (HS256 with a shared secret).
    header = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    payload = b64(json.dumps({"sub": 1, "role": "customer", "exp": int(time.time()) + 3600}).encode())
    signature = hmac.new(b"the-old-shared-secret", f"{header}.{payload}".encode(), hashlib.sha256).digest()
    return f"{header}.{payload}.{b64(signature)}"


def call(path, token):
    req = urllib.request.Request(GATEWAY + path)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, res.read().decode()[:50]
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read() or b"{}").get("error", "")[:50]


user = {"grant_type": "password", "username": USERNAME, "password": PASSWORD}
good = keycloak_token({**user, "client_id": "edemand-web", "client_secret": env("KC_WEB_CLIENT_SECRET")})
wrong_audience = keycloak_token({**user, "client_id": "other-app"})
short_lived = keycloak_token({**user, "client_id": "edemand-web-short"})
print("waiting 6 seconds so the short-lived token expires ...")
time.sleep(6)

cases = [  # (name, token, expected status)
    ("real token for this user", good, 200),
    ("no token", None, 401),
    ("forged (uid changed, old signature)", forge(good), 401),
    ("expired (5-second token, 6 s later)", short_lived, 401),
    ("wrong audience (token for other-app)", wrong_audience, 401),
    ("old HS256 token (shared secret)", old_style_token(), 401),
]
failed = 0
for path in ("/api/notifications", "/api/customer/transactions"):
    print(path)
    for name, token, expected in cases:
        status, body = call(path, token)
        ok = status == expected
        failed += not ok
        print(f"  {'PASS' if ok else 'FAIL'}  {name:<38} {status}  {body}")
print("all as expected" if not failed else f"{failed} unexpected answer(s)")
sys.exit(1 if failed else 0)