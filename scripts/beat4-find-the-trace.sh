#!/usr/bin/env bash
# Demo beat 4: find the trace.
#   bash scripts/beat4-find-the-trace.sh     (from the repository root, with the stack up)
set -u
cd "$(dirname "$0")/.."

PY=""
for c in python3 python py; do
  if "$c" -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && { echo "Python 3.8+ is needed." >&2; exit 2; }

"$PY" scripts/beat4-find-the-trace.py