"""Area B check: send different tokens through the gateway and print what each service answers.

    python scripts/try-tokens.py

Reads the monolith's client secret from .env, so run it from the repository root.
"""
import base64
import json
import urllib.error
import urllib.parse
import urllib.request

GATEWAY = "http://localhost:3000"
TOKEN_URL = "http://localhost:8081/realms/edemand/protocol/openid-connect/token"


def env(name):
    with open(".env", encoding="utf-8") as f:
        for line in f:
            if line.strip().startswith(name + "="):
                return line.strip().split("=", 1)[1]
    raise SystemExit(f"{name} is missing from .env")


def keycloak_token(form):
    req = urllib.request.Request(TOKEN_URL, data=urllib.parse.urlencode(form).encode())
    with urllib.request.urlopen(req, timeout=5) as res:
        return json.load(res)["access_token"]


def forge(token):
    # Change what the token says (pretend to be customer 1) but keep Keycloak's old signature.
    header, payload, signature = token.split(".")
    claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    claims.update({"uid": 1, "role": "customer"})
    new_payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"{header}.{new_payload}.{signature}"


def call(path, token):
    req = urllib.request.Request(GATEWAY + path)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status, res.read().decode()[:60]
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read() or b"{}").get("error", "")[:60]


machine = keycloak_token({"grant_type": "client_credentials", "client_id": "monolith",
                          "client_secret": env("KC_MONOLITH_CLIENT_SECRET")})
cases = [
    ("no token", None),
    ("garbage", "not-a-token"),
    ("forged (edited Keycloak token)", forge(machine)),
    ("real Keycloak token", machine),
]
for path in ("/api/notifications", "/api/customer/transactions"):
    print(path)
    for name, token in cases:
        status, body = call(path, token)
        print(f"  {name:<32} {status}  {body}")