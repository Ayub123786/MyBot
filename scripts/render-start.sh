#!/bin/sh
set -eu

mkdir -p "${OMB_DATA_DIR:-/data/.openmausbot}"

node /app/dist-server/server-launcher.js &
SERVER_PID=$!

cleanup() {
  kill -TERM "$SERVER_PID" 2>/dev/null || true
  wait "$SERVER_PID" 2>/dev/null || true
}
trap cleanup INT TERM

caddy run --config /app/render/Caddyfile --adapter caddyfile &
CADDY_PID=$!

while kill -0 "$SERVER_PID" 2>/dev/null && kill -0 "$CADDY_PID" 2>/dev/null; do
  sleep 1
done

cleanup
kill -TERM "$CADDY_PID" 2>/dev/null || true
wait "$CADDY_PID" 2>/dev/null || true
exit 1
