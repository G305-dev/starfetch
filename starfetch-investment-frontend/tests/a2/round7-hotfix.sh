#!/usr/bin/env bash
# STANDS THE PORTAL UP AND RUNS THE ROUND 7 MUTATION-SAFETY BROWSER TESTS.
#
# Reuses the evidence rig deliberately: the SHIPPED components, the SHIPPED client and
# the SHIPPED BFF pipeline are what these tests are about. A separate harness could
# pass while the real path was broken.
#
# Everything it starts, it stops. Everything it writes, it writes under A2_EVIDENCE_DIR.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$HERE/../.." && pwd)"
HARNESS_DIR="${A2_HARNESS_DIR:-$APP_DIR/../../a2-harness}"

: "${A2_EVIDENCE_DIR:?set A2_EVIDENCE_DIR}"
export A2_CERT_DIR="${A2_CERT_DIR:-$HARNESS_DIR}"
export A2_STUB_PORT="${A2_STUB_PORT:-4020}"
export A2_PROXY_PORT="${A2_PROXY_PORT:-3443}"
export PROXY_PORT="$A2_PROXY_PORT"
export UPSTREAM_LOG="${UPSTREAM_LOG:-$A2_EVIDENCE_DIR/upstream.jsonl}"
export CAPTURE_OUT="${CAPTURE_OUT:-$A2_EVIDENCE_DIR/capture.jsonl}"
export R7_BASE="https://admin.starfetchinvestltd.com.ng:${A2_PROXY_PORT}"
export R7_ADMIN_USER="admin.starfetchinvestltd.com.ng"

STUB_PID=""
APP_PID=""
PROXY_PID=""

cleanup() {
  # ONLY THE PROCESSES THIS SCRIPT STARTED. Never a pattern match — `pkill -f a2-stub`
  # would also kill a stub belonging to another run, and on this machine it kills the
  # shell wrapper too.
  for pid in "$PROXY_PID" "$APP_PID" "$STUB_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
  sleep 1
  for pid in "$PROXY_PID" "$APP_PID" "$STUB_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
  done
}
trap cleanup EXIT

echo "== starting the synthetic backend =="
node "$HARNESS_DIR/a2-stub.cjs" > "$A2_EVIDENCE_DIR/stub-round7.log" 2>&1 &
STUB_PID=$!
sleep 3
kill -0 "$STUB_PID" 2>/dev/null || { echo "the stub failed to start; see $A2_EVIDENCE_DIR/stub-round7.log"; exit 1; }

echo "== starting the portal =="
( cd "$APP_DIR" && NODE_EXTRA_CA_CERTS="$A2_CERT_DIR/stub-cert.pem" node node_modules/next/dist/bin/next start -p "${APP_PORT:-3130}" > "$A2_EVIDENCE_DIR/app-round7.log" 2>&1 ) &
APP_PID=$!
sleep 12
kill -0 "$APP_PID" 2>/dev/null || { echo "the portal failed to start; see $A2_EVIDENCE_DIR/app-round7.log"; exit 1; }

echo "== starting the TLS proxy =="
PROXY_BIND=127.0.0.1 node "$HARNESS_DIR/proxy.cjs" > "$A2_EVIDENCE_DIR/proxy-round7.log" 2>&1 &
PROXY_PID=$!
sleep 3
kill -0 "$PROXY_PID" 2>/dev/null || { echo "the proxy failed to start; it only binds loopback by design"; exit 1; }

echo "== running the browser tests =="
set +e
R7_BASE="$R7_BASE" R7_ADMIN_USER="$R7_ADMIN_USER" A2_STUB_PORT="$A2_STUB_PORT" \
  node "$HERE/round7-mutation-safety.browser.cjs"
STATUS=$?
set -e

exit "$STATUS"
