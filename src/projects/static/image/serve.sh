#!/bin/sh
# Runs a Caddy command on the server configuration: `run` by default.
# Route N listens on the internal port plus N, the port order of the platform.
set -eu
for name in $(grep -o 'ROUTE_PORT_[0-9]*' /etc/caddy/routes.caddy); do
  export "$name=$((UNDERPOST_INTERNAL_PORT + ${name#ROUTE_PORT_}))"
done
exec caddy "${1:-run}" --config /etc/caddy/Caddyfile --adapter caddyfile
