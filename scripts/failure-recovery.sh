#!/usr/bin/env bash
# Demo beat 2: the system survives three faults on the monolith -> payment-svc call, and the
# concurrent-booking race is fixed.
#   bash scripts/beat2-failure-recovery.sh     (from the repository root, with the stack up)
set -u
cd "$(dirname "$0")/.."

PY=""
for c in python3 python py; do
  if "$c" -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && { echo "Python 3.8+ is needed." >&2; exit 2; }

failed=0
echo "== Part 1/2: fault switches (lost reply, slow reply, outage, late write)"
"$PY" scripts/failure-recovery.py || failed=1
echo
echo "== Part 2/2: race: 10 identical bookings at the same moment"
docker compose run --rm test node --test test/booking-race.test.js || failed=1
echo
[ "$failed" -eq 0 ] && echo "BEAT 2 PASSED" || echo "BEAT 2 FAILED: see above"
exit "$failed"