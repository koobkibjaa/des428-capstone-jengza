"""Ask Keycloak for a token and print what is inside it (Area B check).

    python scripts/show-token.py                       -> the monolith's machine token (client credentials)
    python scripts/show-token.py customer-1 <password> -> a user's token (after that user has logged in once)

Reads the client secrets from .env, so run it from the repository root.
"""
import base64
import json
import sys
import urllib.parse
import urllib.request

TOKEN_URL = "http://localhost:8081/realms/edemand/protocol/openid-connect/token"


def env(name):
    with open(".env", encoding="utf-8") as f:
        for line in f:
            if line.strip().startswith(name + "="):
                return line.strip().split("=", 1)[1]
    sys.exit(f"{name} is missing from .env")


if len(sys.argv) >= 3:
    form = {"grant_type": "password", "client_id": "edemand-web", "client_secret": env("KC_WEB_CLIENT_SECRET"),
            "username": sys.argv[1], "password": sys.argv[2]}
else:
    form = {"grant_type": "client_credentials", "client_id": "monolith",
            "client_secret": env("KC_MONOLITH_CLIENT_SECRET")}

req = urllib.request.Request(TOKEN_URL, data=urllib.parse.urlencode(form).encode())
with urllib.request.urlopen(req, timeout=5) as res:
    token = json.load(res)["access_token"]

payload = token.split(".")[1]
payload += "=" * (-len(payload) % 4)
claims = json.loads(base64.urlsafe_b64decode(payload))
for key in ("iss", "aud", "azp", "uid", "role", "email", "exp"):
    print(f"{key:>5}: {claims.get(key)}")