#!/bin/bash
# Entrypoint. As a Home Assistant add-on, settings come from /data/options.json.
# Started as root (the default), it gives each service's files to that service's
# own user (users.sh) and start.sh then runs every service as that user; only
# the supervisor itself stays root. Where that cannot work (`--user 10001`,
# missing capabilities, a /data that refuses chown, HAMSTR_SINGLE_USER=1)
# everything runs as uid 10001, without separation between the services.
set -euo pipefail
. /app/users.sh
if [ -f /data/options.json ]; then
	eval "$(node /app/ha-options.mjs /data/options.json)"
fi
if [ "$(id -u)" != 0 ]; then
	[ -w /data ] || { log "/data is not writable for uid $(id -u); give it to that uid, or start the container as root"; exit 1; }
	export SEPARATE_USERS=0
	exec /app/start.sh
fi
if [ "${HAMSTR_SINGLE_USER:-0}" != 1 ] && can_separate; then
	separate_data
	export SEPARATE_USERS=1
	exec /app/start.sh
fi
log "services share uid 10001: no separation between them"
[ "$(stat -c %u /data)" = 10001 ] || chown -R 10001:10001 /data
export SEPARATE_USERS=0
exec setpriv --reuid=10001 --regid=10001 --clear-groups --inh-caps=-all /app/start.sh
