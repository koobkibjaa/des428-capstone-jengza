#!/usr/bin/env bash
# Demo beat 1: one booking goes through every seam: book -> pay -> RabbitMQ -> complete -> payout
# -> notifications, all through the gateway on http://localhost:3000.
#   bash scripts/beat1-happy-path.sh     (from the repository root, with the stack up)
set -u
cd "$(dirname "$0")/.."

PY=""
for c in python3 python py; do
  if "$c" -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && { echo "Python 3.8+ is needed." >&2; exit 2; }

"$PY" scripts/beat1-happy-path.py
failed=$?
echo
[ "$failed" -eq 0 ] && echo "BEAT 1 PASSED" || echo "BEAT 1 FAILED: see above"
exit "$failed"