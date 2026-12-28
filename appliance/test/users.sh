#!/usr/bin/env bash
# The services' separation (appliance/users.sh): who runs as whom, what code that
# broke out of celld could read, taking over a /data from before the split and
# going back, and the single-user fallbacks. The cases run at the same time.
#
#   docker build -f appliance/Dockerfile -t celld-appliance . && appliance/test/users.sh
#
# OLD_IMAGE: also upgrade from that release and go back to it, for example
# ghcr.io/poesterlin/celld-sites-appliance:0.3.9.
set -euo pipefail
IMAGE=${APPLIANCE_IMAGE:-celld-appliance}
RUN=appliance-users-$$
OUT=$(mktemp -d)
cleanup() {
	docker ps -aq --filter "name=^$RUN-" | xargs -r docker rm -fv >/dev/null 2>&1 || true
	docker volume ls -q --filter "name=^$RUN-" | xargs -r docker volume rm >/dev/null 2>&1 || true
	rm -rf "$OUT"
}
trap cleanup EXIT

fail() { echo "FAIL: $*"; docker logs --tail 25 "$C" 2>&1 || true; exit 1; }
# start <image> [docker args]: a fresh container on this case's volume, healthy.
start() {
	local image=$1 t0=$SECONDS; shift
	docker rm -f "$C" >/dev/null 2>&1 || true
	docker run -d --name "$C" --init --health-interval 2s -v "$C:/data" -e HAMSTR_AUTH=none "$@" "$image" >/dev/null
	until [ "$(docker inspect -f '{{.State.Health.Status}}' "$C")" = healthy ]; do
		[ "$(docker inspect -f '{{.State.Running}}' "$C")" = true ] || fail "$image exited"
		[ $((SECONDS - t0)) -lt 120 ] || fail "$image not healthy"
		sleep 1
	done
}
# stop: a clean exit, everything stopped (Docker would kill it at 60 s).
stop() {
	docker stop -t 60 "$C" >/dev/null
	[ "$(docker inspect -f '{{.State.ExitCode}}' "$C")" = 0 ] || fail "stop: exit code $(docker inspect -f '{{.State.ExitCode}}' "$C")"
}
users() { docker exec "$C" sh -c 'for p in /proc/[0-9]*; do c=$(tr "\0" " " < $p/cmdline 2>/dev/null) || continue; case "$c" in
	"versitygw "*) n=s3 ;; "celld "*) n=celld ;; "node hamstr/"*) n=hamstr ;; "tailscaled "*) n=tailscaled ;; "caddy run"*) n=caddy ;; *) continue ;; esac
	echo "$n=$(stat -c %U $p)"; done' | sort | xargs; }
SPLIT="caddy=caddy celld=celld hamstr=hamstr s3=s3 tailscaled=hamstr"
SHARED="caddy=celld celld=celld hamstr=celld s3=celld tailscaled=celld"
secrets() { docker exec -u 0 "$C" sha256sum /data/secrets.env | cut -d' ' -f1; }

case_split() {
	# Port 80 on a host where only root may bind it, as on Home Assistant.
	start "$IMAGE" -e CF_DNS_API_TOKEN=canary-dns -e OIDC_CLIENT_SECRET=canary-oidc \
		-e HTTP_PORT=80 --sysctl net.ipv4.ip_unprivileged_port_start=1024
	docker exec "$C" curl -fsS -o /dev/null http://127.0.0.1:80/ || fail "port 80"
	[ "$(users)" = "$SPLIT" ] || fail "users: $(users)"
	# As celld: none of the others' files, processes or sockets.
	docker exec -u celld "$C" bash -c '
		bad=0; no() { echo "celld could: $*"; bad=1; }
		for f in /data/secrets.env /data/hamstr /data/s3 /data/tailscale /data/names /data/tls /data/caddy /tmp/appliance/hamstr /tmp/appliance/caddy-admin; do
			[ -e "$f" ] || no "not even find $f"
			[ ! -r "$f" ] && [ ! -w "$f" ] || no "open $f"
		done
		ls /data >/dev/null 2>&1 && no "list /data"
		touch /data/x 2>/dev/null && no "write to /data"
		mv /tmp/appliance /tmp/gone 2>/dev/null && no "move the socket directory"
		[ -r /data/celld ] && [ -w /data/celld ] || no "NOT use its own directory"
		seen=0
		for p in /proc/[0-9]*; do
			[ "$(stat -c %U "$p" 2>/dev/null)" = celld ] && continue
			seen=$((seen + 1))
			cat "$p/environ" >/dev/null 2>&1 && no "read the environment of $(tr "\0" " " < "$p/cmdline")"
			kill -0 "${p#/proc/}" 2>/dev/null && no "signal ${p#/proc/}"
		done
		[ $seen -ge 5 ] || no "NOT see the other processes (test broken)"
		exit $bad' || fail "celld reaches the other services"
	# Each service's environment, by name only. --privileged: not even root can read
	# another user's without CAP_SYS_PTRACE.
	check() { # <process> <forbidden> <required> <capabilities>
		docker exec --privileged "$C" bash -c '
			for p in /proc/[0-9]*; do
				tr "\0" " " < $p/cmdline 2>/dev/null | grep "^$1" >/dev/null || continue
				names=$(tr "\0" "\n" < $p/environ | cut -d= -f1)
				hit=$(grep -xE "$2" <<<"$names") && { echo "$1 has" $hit; exit 1; }
				grep -xE "$3" <<<"$names" >/dev/null || { echo "$1 lacks $3"; exit 1; }
				[ $((16#$(sed -n "s/^CapEff:[[:space:]]*//p" $p/status))) = "$4" ] || { echo "$1 has other capabilities than $4"; exit 1; }
				exit 0
			done
			echo "no process $1"; exit 1' check "$1" "$2" "$3" "${4:-0}" || fail "environment"
	}
	local all="S3_ACCESS_KEY|S3_SECRET_KEY|HAMSTR_SECRET|CF_DNS_API_TOKEN"
	local tokens="ADMIN_TOKEN|READ_TOKEN|PROXY_TOKEN|AUTH_KEY|OIDC_.*"
	check "versitygw " "$all|$tokens" ROOT_SECRET_ACCESS_KEY
	check "celld " "$all|OIDC_.*|ROOT_.*" ADMIN_TOKEN
	check "node hamstr/" "S3_.*|AWS_.*|READ_TOKEN|CF_.*" HAMSTR_SECRET
	check "tailscaled " "$all|$tokens" PATH
	check "caddy run" "$all|$tokens" HTTP_PORT 1024 # NET_BIND_SERVICE only
	docker exec -u hamstr "$C" tailscale --socket=/tmp/appliance/hamstr/tailscaled.sock status --json >/dev/null || fail "Hamstr cannot talk to tailscaled"
	docker exec "$C" /app/with-env /app/admin.sh GET /overview | grep '{' >/dev/null || fail "with-env"
	stop
	docker logs "$C" 2>&1 | grep -E "appliance: .* stopped after" | xargs
	echo "own users, own environments; celld reaches none of the other services' files, processes or sockets"
}

# A volume with the old layout (everything uid 10001), taken over and given back.
upgrade() { # <old image> [docker args for it]
	local old=$1 before; shift
	start "$old" "$@"
	before=$(secrets)
	docker exec "$C" sh -c 'echo note > /data/hamstr/marker; chown 10001:10001 /data/hamstr/marker'
	docker exec "$C" find /data ! -user 10001 | grep . && fail "expected the old layout"
	stop
	start "$IMAGE"
	[ "$(users)" = "$SPLIT" ] || fail "after the upgrade: $(users)"
	[ "$(secrets)" = "$before" ] || fail "secrets.env changed"
	docker exec -u hamstr "$C" grep -q note /data/hamstr/marker || fail "Hamstr cannot read its old files"
	docker exec "$C" bash -c 'for d in s3:s3 celld:celld hamstr:hamstr tailscale:hamstr caddy:caddy; do find /data/${d%:*} ! -user ${d#*:}; done' | grep . && fail "files left with the old owner"
	docker exec "$C" /app/with-env /app/admin.sh GET /overview >/dev/null || fail "celld after the upgrade"
	stop
	# Power cut halfway: some files moved over, the directory itself not yet.
	docker run --rm --entrypoint bash -v "$C:/data" "$IMAGE" -c 'chown celld:celld /data/s3; find /data/s3 -mindepth 1 | head -n 3 | xargs -d "\n" chown -h celld:celld'
	start "$IMAGE"
	docker exec "$C" find /data/s3 ! -user s3 | grep . && fail "an interrupted takeover was not finished"
	stop
	start "$old" "$@"
	[ "$(secrets)" = "$before" ] || fail "secrets.env changed on the way back"
	docker exec "$C" find /data ! -user 10001 | grep . && fail "the old layout did not come back"
	stop
	echo "upgraded from $old${*:+ ($*)}, survived an interrupted takeover, and went back"
}
case_layout() { upgrade "$IMAGE" -e HAMSTR_SINGLE_USER=1; }
case_release() { [ -z "${OLD_IMAGE:-}" ] && { echo "skipped (OLD_IMAGE not set)"; return; }; upgrade "$OLD_IMAGE"; }

case_shared() {
	docker run --rm --entrypoint chown -v "$C:/data" "$IMAGE" 10001:10001 /data
	start "$IMAGE" --user 10001:10001 --cap-drop ALL --cap-add NET_BIND_SERVICE
	[ "$(users)" = "$SHARED" ] || fail "--user 10001: $(users)"
	stop
	# Root, but only what the old entrypoint needed.
	start "$IMAGE" --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add NET_BIND_SERVICE
	[ "$(users)" = "$SHARED" ] || fail "few capabilities: $(users)"
	docker logs "$C" 2>&1 | grep "no separation" >/dev/null || fail "the fallback is not logged"
	# No stop here: without CAP_KILL, Docker's init cannot signal the services.
	echo "--user 10001 and a root without the capabilities still work, sharing one user"
}

pids=()
for name in split layout release shared; do
	C=$RUN-$name
	docker volume create "$C" >/dev/null
	(trap - EXIT; t0=$SECONDS; "case_$name" > "$OUT/$name" 2>&1; rc=$?; echo "($((SECONDS - t0)) s)" >> "$OUT/$name"; exit $rc) &
	pids+=("$!")
done
status=0
i=0
for name in split layout release shared; do
	wait "${pids[$i]}" || status=1
	i=$((i + 1))
	echo "== $name"; cat "$OUT/$name"
done
[ $status = 0 ] && echo PASS
exit $status
