#!/bin/sh
# ON_CERT_CHANGE of the names agent, as its user. Same hostname: reload Caddy so
# it serves the renewed certificate. New hostname (the name was released and
# registered again): Hamstr and Caddy were started for the old one, so stop
# Caddy; the supervisor then stops the rest and the container restarts.
set -eu
. /app/ports.env
. "$RUN_DIR/caddy.env"
socket="unix/$RUN_DIR/caddy-admin/admin.sock"
if [ "$(cat /data/tls/hostname)" != "$TLS_HOSTNAME" ]; then
	echo "appliance: hostname changed to $(cat /data/tls/hostname); restarting" >&2
	exec caddy stop --address "$socket"
fi
exec caddy reload --force --config /app/caddy/tls.caddy --adapter caddyfile --address "$socket"
