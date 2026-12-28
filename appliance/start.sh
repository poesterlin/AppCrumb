#!/bin/bash
# Supervisor: S3 store, the celld node (which deploys the router), the names
# agent's first certificate, then Hamstr and Caddy. If any of them exits, the
# rest are stopped and the container exits, so the restart policy (Docker,
# Home Assistant's watchdog) restarts it as a whole.
#
# With SEPARATE_USERS=1 (run.sh) this runs as root and starts each service as its
# own user, with only the environment it needs (users.sh).
set -euo pipefail
. /app/users.sh
. /app/ports.env
umask 077
: "${SEPARATE_USERS:=0}"
make_run_dir
[ "$SEPARATE_USERS" = 1 ] || mkdir -p /data/s3 /data/celld /data/hamstr /data/tailscale /data/caddy

# First start: generate every secret; later starts reuse them.
if [ ! -s /data/secrets.env ]; then
	rnd() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
	{
		echo "S3_ACCESS_KEY=$(rnd | cut -c1-20)"
		echo "S3_SECRET_KEY=$(rnd)"
		echo "ADMIN_TOKEN=$(rnd)"
		echo "READ_TOKEN=$(rnd)"
		echo "PROXY_TOKEN=$(rnd)"
		echo "HAMSTR_SECRET=$(rnd)"
		echo "AUTH_KEY=$(rnd)"
	} > /data/secrets.env.tmp
	mv /data/secrets.env.tmp /data/secrets.env
	log "generated secrets in /data/secrets.env"
fi
set -a; . /data/secrets.env; set +a

export ADMIN_HOST="${ADMIN_HOST:-admin.internal}"
TLS_MODE="${TLS_MODE:-off}"
# Home mode: no sign-in, plain HTTP, a port per crumb. Hostnames are only used
# inside the container then; the browser reaches the shell on any name.
HAMSTR_AUTH="${HAMSTR_AUTH:-required}"
case "$HAMSTR_AUTH" in
required) ;;
none)
	if [ "$TLS_MODE" != off ]; then
		log "home mode is plain HTTP: ignoring TLS_MODE=$TLS_MODE (set HAMSTR_AUTH=required for sign-in and HTTPS)"
		TLS_MODE=off
	fi
	export HAMSTR_AUTH HAMSTR_HOST="${HAMSTR_HOST:-hamstr.internal}" HAMSTR_CRUMB_DOMAIN="${HAMSTR_CRUMB_DOMAIN:-crumbs.internal}"
	export HAMSTR_SCHEME=http HAMSTR_PUBLIC_PORT="$HTTP_PORT" HAMSTR_CRUMB_PORTS="${HAMSTR_CRUMB_PORTS:-20000-20999}"
	log "home mode: no sign-in. Anyone who can reach port $HTTP_PORT is the owner."
	;;
*) log "HAMSTR_AUTH must be required or none"; exit 1 ;;
esac
case "$TLS_MODE" in
off) ;;
names) export HOSTNAME_MODE=service ;;
domain) export HOSTNAME_MODE=domain ;;
*) log "TLS_MODE must be off, names or domain"; exit 1 ;;
esac

pids=()
stop() {
	log "stopping"
	# Front first, the store last: celld drains (about 15 s) and still writes.
	for name in caddy agent hamstr tailscaled celld s3; do
		eval "pid=\${pid_$name:-}"
		[ -n "$pid" ] || continue
		t0=$SECONDS
		kill -TERM "$pid" 2>/dev/null || true
		while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
		log "$name stopped after $((SECONDS - t0)) s"
	done
}
trap 'stop; exit 0' TERM INT

(
	export ROOT_ACCESS_KEY_ID=$S3_ACCESS_KEY ROOT_SECRET_ACCESS_KEY=$S3_SECRET_KEY VGW_FSYNC="${S3_FSYNC:-true}"
	keep_env 'ROOT_ACCESS_KEY_ID|ROOT_SECRET_ACCESS_KEY|VGW_.*'
	exec_as s3 versitygw --quiet --port "127.0.0.1:$S3_PORT" posix /data/s3
) &
pid_s3=$!; pids+=("$pid_s3")

# --- Certificate (TLS_MODE names / domain) ------------------------------------
# The names agent registers (names) or uses DOMAIN at DNS_PROVIDER (domain) and
# gets a wildcard certificate by DNS-01. It sees none of the secrets above; it
# keeps the rest, since every DNS provider has its own variables.
# Replaces the shell it runs in: call it in a subshell.
agent() {
	unset S3_ACCESS_KEY S3_SECRET_KEY ADMIN_TOKEN READ_TOKEN PROXY_TOKEN HAMSTR_SECRET AUTH_KEY OIDC_CLIENT_SECRET
	export HAMSTR_DATA=/data LEGO_BIN=lego TLS_GROUP_READ=$SEPARATE_USERS
	exec_as names node /app/names/agent.ts "$@"
}
if [ "$TLS_MODE" != off ]; then
	# The address the name points at. Unset: this host's Tailscale address,
	# visible when the container shares the host network (Home Assistant add-on).
	if [ -z "${ADDRESS_IPV4:-}${ADDRESS_IPV6:-}" ] && [ "$TLS_MODE" = names ]; then
		ADDRESS_IPV4=$(node -e '
			const all = Object.values(require("os").networkInterfaces()).flat();
			const ts = all.find((a) => a.family === "IPv4" && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address));
			process.stdout.write(ts?.address ?? "");')
		[ -n "$ADDRESS_IPV4" ] || { log "TLS_MODE=names: no Tailscale address found; set ADDRESS_IPV4"; exit 1; }
		export ADDRESS_IPV4
		log "publishing the Tailscale address $ADDRESS_IPV4"
	fi
	# First start (or no certificate yet): get one before serving. Retries, so
	# a box that boots before its network comes up gets there eventually.
	delay=10
	until [ -s /data/tls/cert.pem ]; do
		(agent once) && break
		log "no certificate yet; retrying in $delay s"
		sleep "$delay" & wait $!
		delay=$(( delay < 300 ? delay * 2 : 300 ))
	done
	export TLS_HOSTNAME
	TLS_HOSTNAME=$(cat /data/tls/hostname)
	log "TLS for $TLS_HOSTNAME and *.$TLS_HOSTNAME"
	# By default the install's name is the shell, and crumbs live below it.
	export HAMSTR_HOST="${HAMSTR_HOST:-$TLS_HOSTNAME}"
	export HAMSTR_CRUMB_DOMAIN="${HAMSTR_CRUMB_DOMAIN:-$TLS_HOSTNAME}"
fi

: "${HAMSTR_HOST:?Set HAMSTR_HOST (the Hamstr hostname)}"
: "${HAMSTR_CRUMB_DOMAIN:?Set HAMSTR_CRUMB_DOMAIN (crumbs are crumb-<id>.<this>)}"
export HAMSTR_SCHEME="${HAMSTR_SCHEME:-https}"
# Seeds Settings → Stores on a fresh data dir; afterwards admins manage catalogs in Hamstr.
export HAMSTR_STORE="${HAMSTR_STORE:-https://appcrumb.store}"
export HAMSTR_STORE_PUBLIC="${HAMSTR_STORE_PUBLIC:-$HAMSTR_STORE}"
case "$HAMSTR_HOST" in "$ADMIN_HOST") log "HAMSTR_HOST must not be $ADMIN_HOST"; exit 1 ;; esac

# --- celld node -------------------------------------------------------------
# celld's info log is a few lines a second of routine; CELLD_LOG=info for them.
(
	export RUST_LOG="${CELLD_LOG:-warn}" \
		CELLD_BUCKET=s3://celld S3_ENDPOINT="http://127.0.0.1:$S3_PORT" AWS_REGION=us-east-1 \
		CELLD_LISTEN="127.0.0.1:$CELLD_PORT" CELLD_INTERNAL_LISTEN="127.0.0.1:$CELLD_INTERNAL_PORT" \
		AWS_ACCESS_KEY_ID=$S3_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$S3_SECRET_KEY \
		AUTH_URL="${AUTH_URL:-$HAMSTR_SCHEME://$HAMSTR_HOST/auth}" \
		SITE_MAX_INFLIGHT="${SITE_MAX_INFLIGHT:-128}" SITE_MAX_OBJECTS="${SITE_MAX_OBJECTS:-1000}" \
		SITE_MAX_SUBREQUESTS="${SITE_MAX_SUBREQUESTS:-1000}" \
		CELLD_LTX_RETENTION_SECS="${CELLD_LTX_RETENTION_SECS:-3600}" \
		CELLD_V8_HEAP_LIMIT_MB="${CELLD_V8_HEAP_LIMIT_MB:-256}"
	keep_env 'RUST_.*|CELLD_.*|SITE_.*|S3_ENDPOINT|AWS_.*|ADMIN_(HOST|TOKEN)|READ_TOKEN|PROXY_(TOKEN|SITE_PREFIX)|AUTH_(URL|KEY)'
	exec_as celld /app/entrypoint.sh
) &
pid_celld=$!; pids+=("$pid_celld")

until curl -fsS -o /dev/null "http://127.0.0.1:$CELLD_PORT/.well-known/celld/health" 2>/dev/null; do
	kill -0 "$pid_celld" 2>/dev/null || { log "celld exited during start"; stop; exit 1; }
	sleep 1
done
log "celld is up"

# --- Tailscale (home mode) ---------------------------------------------------
# Logged out and idle until an admin connects a tailnet in Settings → Addresses;
# then Hamstr logs it in and serves the shell and each crumb through it.
# Userspace networking: no TUN device, no root, nothing changes on the host.
# Its state (the machine's key, certificates) lives in /data/tailscale.
TAILSCALE_SOCKET=
if [ "$HAMSTR_AUTH" = none ] && [ "${HAMSTR_TAILSCALE:-on}" != off ]; then
	# As Hamstr's user: tailscaled takes orders only from its own user (or root).
	TAILSCALE_SOCKET=$RUN_DIR/hamstr/tailscaled.sock
	(
		keep_env 'TS_.*'
		exec_as hamstr tailscaled --tun=userspace-networking --statedir=/data/tailscale --socket="$TAILSCALE_SOCKET" \
			--port=0 --no-logs-no-support --verbose="${TAILSCALE_VERBOSE:--1}"
	) &
	pid_tailscaled=$!; pids+=("$pid_tailscaled")
fi

# --- Hamstr, Caddy, renewals ------------------------------------------------------
(
	cd /app
	export PORT=$HAMSTR_PORT HOST=127.0.0.1 HAMSTR_DATA=/data/hamstr \
		HAMSTR_TAILSCALE_SOCKET="$TAILSCALE_SOCKET" \
		CELLD_ADMIN_API="http://127.0.0.1:$CELLD_PORT"
	keep_env 'HAMSTR_.*|OIDC_.*|ADMIN_(HOST|TOKEN)|PROXY_TOKEN|AUTH_KEY|CELLD_(ADMIN|SITES)_API|PORT|HOST|ORIGIN|(PROTOCOL|HOST|PORT|ADDRESS)_HEADER|XFF_DEPTH|BODY_SIZE_LIMIT|(SHUTDOWN|IDLE)_TIMEOUT'
	exec_as hamstr node hamstr/server.ts
) &
pid_hamstr=$!; pids+=("$pid_hamstr")

# What the Caddyfiles read, also for cert-changed.sh's reload.
printf 'export ADMIN_HOST=%q HAMSTR_HOST=%q HAMSTR_CRUMB_DOMAIN=%q TLS_HOSTNAME=%q\n' \
	"$ADMIN_HOST" "$HAMSTR_HOST" "$HAMSTR_CRUMB_DOMAIN" "${TLS_HOSTNAME:-}" > "$RUN_DIR/caddy.env"
chmod 644 "$RUN_DIR/caddy.env"
if [ "$HAMSTR_AUTH" = none ]; then caddyfile=home; elif [ "$TLS_MODE" = off ]; then caddyfile=http; else caddyfile=tls; fi
caddy_env='ADMIN_HOST|HAMSTR_(HOST|CRUMB_DOMAIN|AUTH|PORT)|TLS_HOSTNAME|(HTTP|HTTPS|CELLD|HEALTH|INGRESS)_PORT|RUN_DIR'
(keep_env "$caddy_env"; exec_as caddy node /app/panel.mjs "$RUN_DIR/caddy/panel")
(keep_env "$caddy_env"; exec_as caddy caddy run --config "/app/caddy/$caddyfile.caddy" --adapter caddyfile) &
pid_caddy=$!; pids+=("$pid_caddy")

if [ "$TLS_MODE" != off ]; then
	(export ON_CERT_CHANGE=/app/cert-changed.sh; agent run) &
	pid_agent=$!; pids+=("$pid_agent")
fi

# The first process to exit takes the container down.
set +e
wait -n "${pids[@]}"
status=$?
log "a process exited ($status); stopping the rest"
stop
exit $(( status == 0 ? 1 : status ))
