## Boot
    cp .env.example .env            # Windows: copy .env.example .env
    docker compose up -d --build --wait


## Reset to first boot
    docker compose down -v
    docker compose up -d --build --wait

## Where things are
| What | URL |
|---|---|
| The app, through the gateway | http://localhost:3000 |
| Keycloak admin | http://localhost:8081 |
| RabbitMQ management | http://localhost:15672 |
| Jaeger (traces) | http://localhost:16686 |
| Prometheus | http://localhost:9090 |
| Grafana | http://localhost:3001 |

## Seeded logins (password for all: `eDemand-2026!`)
| Role | Email |
|---|---|
| Customer | nong@example.com, somchai@example.com, aom@example.com |
| Provider | sparkle@example.com, fixit@example.com |
| Admin | admin@edemand.test |

## Four demo scripts

Run the beats on a fresh stack (see "Reset to first boot" above): the monolith rebuilds its database on every boot, so the other services must start empty too.

### Beat 1: happy path
    bash scripts/beat1-happy-path.sh
expected output:

    PASS  booking placed  201
    PASS  payment-svc holds one intent waiting for payment  requires_payment
    PASS  payment accepted  200
    PASS  the monolith marked the booking paid  after 1.0 s
    PASS  confirm / start / complete  200
    PASS  charge and provider payout recorded once each  charge=64200, payout_credit=54570
    PASS  Sparkle was told the payment arrived  ['booking_status', 'payment_received']
    PASS  Nong was told the job is done (and asked for a review)  ['booking_status', 'rating_request']
    BEAT 1 PASSED

### Beat 2: failure recovery
    bash scripts/beat2-failure-recovery.sh
expected output:

    == 1/3 lost reply     PASS  booking succeeds after a retry; exactly one intent
    == 2/3 slow reply     PASS  booking succeeds on the retry; still exactly one intent
    == 3/3 outage         PASS  retries outlasted the outage; exactly one intent
    == late write         answer: 503, booking 'cancelled', intent 'cancelled'
                          PASS: no live payment intent for the cancelled booking.
    == race               10 identical bookings -> one consistent outcome
    BEAT 2 PASSED

### Beat 3: auth rejection
    bash scripts/beat3-auth-rejection.sh
expected output:

    /api/notifications and /api/customer/transactions:
      PASS  real token for this user        200
      PASS  no token / forged / expired / wrong audience / old HS256   401
    Nong asks for GET /api/jobs/<id> -> 403
    BEAT 3 PASSED: every bad token got 401, and the other customer's job stayed private (403).

### Beat 4: find the trace
    bash scripts/beat4-find-the-trace.sh
expected output:

    2. trace <id>: 14 spans, services in order: monolith -> payment
    3. log lines with the same request id:
       monolith: 1 line(s)
       payment: 1 line(s)
    BEAT 4 PASSED
