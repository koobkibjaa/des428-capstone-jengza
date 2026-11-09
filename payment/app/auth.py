import jwt
from fastapi import Request

from . import config
from .errors import ApiError

# Keycloak signs tokens with its private key; we check them with its public keys (JWKS), fetched once
# and cached. A token must come from our realm (issuer) and be meant for this service (audience).
AUDIENCE = "payment-svc"
_jwks = jwt.PyJWKClient(f"{config.OIDC_ISSUER}/protocol/openid-connect/certs", cache_keys=True)


def _verify(token):
    key = _jwks.get_signing_key_from_jwt(token).key
    payload = jwt.decode(token, key, algorithms=["RS256"], audience=AUDIENCE, issuer=config.OIDC_ISSUER)
    # "sub" in a Keycloak token is Keycloak's own id; the user's id in our system is the "uid" claim.
    return {"sub": payload.get("uid"), "role": payload.get("role")}


def get_auth(request: Request):
    token = None
    header = request.headers.get("authorization", "")
    if header.startswith("Bearer ") and header[7:].strip():
        token = header[7:].strip()
    if not token:
        token = request.cookies.get("edemand_token")
    if not token:
        raise ApiError(401, "missing bearer token")
    try:
        return _verify(token)
    except jwt.PyJWTError as err:
        raise ApiError(401, f"invalid token: {err}")
