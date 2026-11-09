# Every setting comes from the environment, read once at start. docker-compose.yml declares a
# working value for each one so a clean clone boots without a .env.
import os

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://payments:payments-dev@localhost:5432/payments")


# Keycloak-issued tokens, checked against Keycloak's public keys (see auth.py).
# The "role" claim that only machine tokens carry (the monolith's client in Keycloak sets it);
# required on every /internal/* route.
INTERNAL_ROLE = "service"

# Our Keycloak realm. Only tokens it issued are accepted (the "iss" claim must match exactly).
OIDC_ISSUER = os.environ.get("OIDC_ISSUER", "http://keycloak:8080/realms/edemand")

# The payment gateway signs its callbacks with this shared secret (it cannot hold a Keycloak token).

EXCHANGE = "edemand.events"
QUEUE = "payment-service.events"
DEAD_LETTER_EXCHANGE = "payment-service.dlx"

WEBHOOK_SECRET = os.environ["WEBHOOK_SECRET"]
DEAD_LETTER_QUEUE = "payment-service.events.dead"
#==============================
# Where payment-service delivers its outbox events (payment.succeeded) for now. Area C: RabbitMQ.
MONOLITH_URL = os.environ.get("MONOLITH_URL", "http://monolith:3000")
