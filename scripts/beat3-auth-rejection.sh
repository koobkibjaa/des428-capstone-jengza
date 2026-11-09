#!/usr/bin/env bash
# Demo beat 3: a bad token is refused with 401, and a user cannot read another user's data.
#
#   bash scripts/beat3-auth-rejection.sh        (from the repository root, with the stack up)
#
# Part 1 sends six kinds of token through the gateway to both new services (notification-svc and
# payment-svc): a real Keycloak token is accepted (200); no token, a forged one, an expired one, one
# meant for another app (wrong audience) and an old shared-secret token are all refused with 401.
# Part 2 replays the object-level attack on GET /api/jobs/:id that was fixed in Area B (expects 403).
# Exits with 0 only if every answer is the expected one.
set -u
cd "$(dirname "$0")/.."

PY=""
for candidate in python3 python py; do
  if "$candidate" -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >/dev/null 2>&1; then
    PY="$candidate"
    break
  fi
done
if [ -z "$PY" ]; then
  echo "Python 3.8+ is needed to run this demo." >&2
  exit 2
fi

# Keycloak learns a user the first time they log in through the website, so log Nong in once.
curl -s -o /dev/null -X POST http://localhost:3000/api/auth/customer/login \
  -H "Content-Type: application/json" \
  -d '{"email":"nong@example.com","password":"eDemand-2026!"}'

failed=0
echo "== Part 1/2: six kinds of token, through the gateway, to both new services"
"$PY" scripts/try-tokens.py || failed=1
echo
echo "== Part 2/2: object-level authorization (one customer asks for another customer's job)"
"$PY" scripts/attack-job-idor.py || failed=1
echo

if [ "$failed" -eq 0 ]; then
  echo "BEAT 3 PASSED: every bad token got 401, and the other customer's job stayed private (403)."
else
  echo "BEAT 3 FAILED: see the lines above."
fi
exit "$failed"