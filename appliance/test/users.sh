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
	"versitygw "*:47270*) n=s3i ;; "celld "*:47280*) n=celldi ;; "versitygw "*) n=s3 ;; "celld "*) n=celld ;; "node hamstr/"*) n=hamstr ;; "tailscaled "*) n=tailscaled ;; "caddy run"*) n=caddy ;; *) continue ;; esac
	echo "$n=$(stat -c %U $p)"; done' | LC_ALL=C sort | xargs; }
SPLIT="caddy=caddy celld=celld celldi=celld_isolated hamstr=hamstr s3=s3 s3i=s3_isolated tailscaled=hamstr"
SHARED="caddy=celld celld=celld celldi=celld hamstr=celld s3=celld s3i=celld tailscaled=celld"
# A fingerprint of the secrets; the isolated node's are added to older installs.
secrets() { docker exec -u 0 "$C" grep -v ^ISOLATED_ /data/secrets.env | sha256sum; }

case_split() {
	# Port 80 on a host where only root may bind it, as on Home Assistant.
	start "$IMAGE" -e CF_DNS_API_TOKEN=canary-dns -e OIDC_CLIENT_SECRET=canary-oidc \
		-e HTTP_PORT=80 --sysctl net.ipv4.ip_unprivileged_port_start=1024
	docker exec "$C" curl -fsS -o /dev/null http://127.0.0.1:80/ || fail "port 80"
	[ "$(users)" = "$SPLIT" ] || fail "users: $(users)"
	# As either celld: none of the others' files, processes or sockets.
	local user own other
	for user in "celld celld celld-isolated" "celld_isolated celld-isolated celld"; do
	read -r user own other <<<"$user"
	docker exec -u "$user" "$C" bash -c '
		me=$1 own=$2
		bad=0; no() { echo "$me could: $*"; bad=1; }
		for f in "/data/$3" /data/secrets.env /data/hamstr /data/s3 /data/s3-isolated /data/tailscale /data/names /data/tls /data/caddy /tmp/appliance/hamstr /tmp/appliance/caddy-admin; do
			[ -e "$f" ] || no "not even find $f"
			[ ! -r "$f" ] && [ ! -w "$f" ] || no "open $f"
		done
		ls /data >/dev/null 2>&1 && no "list /data"
		touch /data/x 2>/dev/null && no "write to /data"
		mv /tmp/appliance /tmp/gone 2>/dev/null && no "move the socket directory"
		[ -r "/data/$own" ] && [ -w "/data/$own" ] || no "NOT use its own directory"
		seen=0
		for p in /proc/[0-9]*; do
			[ "$(stat -c %U "$p" 2>/dev/null)" = "$me" ] && continue
			seen=$((seen + 1))
			cat "$p/environ" >/dev/null 2>&1 && no "read the environment of $(tr "\0" " " < "$p/cmdline")"
			kill -0 "${p#/proc/}" 2>/dev/null && no "signal ${p#/proc/}"
		done
		[ $seen -ge 5 ] || no "NOT see the other processes (test broken)"
		exit $bad' check "$user" "$own" "$other" || fail "$user reaches the other services"
	done
	# Nor their ports: only its own store and operator API, and the internet's 443 and 53.
	if docker exec "$C" perl /app/connect-only.pl --check; then
		docker cp -q "$(dirname "$0")/connect.pl" "$C:/connect.pl"
		local port reached ports=47270,47281,53,443
		[ "$(docker exec -u celld_isolated "$C" perl /connect.pl 47181 | xargs)" = "tcp mptcp fast open" ] || fail "without limits every way should connect (test broken)"
		for port in 80 8099 47101 47130 47170 47180 47181 47280; do
			reached=$(docker exec -u celld_isolated "$C" setpriv --no-new-privs perl /app/connect-only.pl $ports perl /connect.pl $port)
			[ -z "$reached" ] || fail "with only $ports, port $port was reached by: $reached"
		done
		[ "$(docker exec -u celld_isolated "$C" setpriv --no-new-privs perl /app/connect-only.pl $ports perl /connect.pl 47281)" = tcp ] || fail "its own port is closed"
		# The running nodes have those limits: one more seccomp filter than the rest.
		filters() { docker exec "$C" bash -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null | grep "^$1" >/dev/null && sed -n "s/^Seccomp_filters:[[:space:]]*//p" $p/status; done; true' filters "$1" | xargs; }
		local base; base=$(filters "node hamstr/")
		[ "$(filters "celld ")" = "$((base + 1)) $((base + 1))" ] || fail "the nodes run without the limits: $(filters "celld ") filters, Hamstr $base"
	else
		echo "NOT TESTED: this kernel cannot limit connections"
	fi
	# Each service's environment, by name only. --privileged: not even root can read
	# another user's without CAP_SYS_PTRACE.
	check() { # <process> <forbidden> <required> <capabilities>
		docker exec --privileged "$C" bash -c '
			for p in /proc/[0-9]*; do
				tr "\0" " " < $p/cmdline 2>/dev/null | grep -E "^$1" >/dev/null || continue
				names=$(tr "\0" "\n" < $p/environ | cut -d= -f1)
				hit=$(grep -xE "$2" <<<"$names") && { echo "$1 has" $hit; exit 1; }
				grep -xE "$3" <<<"$names" >/dev/null || { echo "$1 lacks $3"; exit 1; }
				[ $((16#$(sed -n "s/^CapEff:[[:space:]]*//p" $p/status))) = "$4" ] || { echo "$1 has other capabilities than $4"; exit 1; }
				exit 0
			done
			echo "no process $1"; exit 1' check "$1" "$2" "$3" "${4:-0}" || fail "environment"
	}
	local all="ISOLATED_.*|S3_ACCESS_KEY|S3_SECRET_KEY|HAMSTR_SECRET|CF_DNS_API_TOKEN"
	local tokens="ADMIN_TOKEN|READ_TOKEN|PROXY_TOKEN|AUTH_KEY|OIDC_.*"
	check "versitygw .*:47170" "$all|$tokens" ROOT_SECRET_ACCESS_KEY
	check "versitygw .*:47270" "$all|$tokens" ROOT_SECRET_ACCESS_KEY
	check "celld .*:47180" "$all|OIDC_.*|ROOT_.*" ADMIN_TOKEN
	check "celld .*:47280" "$all|OIDC_.*|ROOT_.*|AUTH_.*" ADMIN_TOKEN
	# The nodes share no key or token.
	docker exec --privileged "$C" bash -c '
		of() { for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null | grep -E "^celld .*:$1" >/dev/null && tr "\0" "\n" < $p/environ | grep -E "^(AWS_(ACCESS|SECRET)_.*|.*_TOKEN)=" | cut -d= -f2-; done; true; }
		[ "$(of 47180 | wc -l)" = 5 ] && [ -z "$(comm -12 <(of 47180 | sort) <(of 47280 | sort))" ]' || fail "the nodes share a secret"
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
	docker exec "$C" bash -c 'for d in s3:s3 celld:celld s3-isolated:s3_isolated celld-isolated:celld_isolated hamstr:hamstr tailscale:hamstr caddy:caddy; do find /data/${d%:*} ! -user ${d#*:}; done' | grep . && fail "files left with the old owner"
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

# Without the second node: as before it existed, and the files stay for when it is back.
case_off() {
	start "$IMAGE"
	stop
	start "$IMAGE" -e HAMSTR_ISOLATED_APPS=off
	[ "$(users)" = "caddy=caddy celld=celld hamstr=hamstr s3=s3 tailscaled=hamstr" ] || fail "users: $(users)"
	docker exec "$C" test -d /data/s3-isolated/celld || fail "the isolated apps' data is gone"
	stop
	echo "HAMSTR_ISOLATED_APPS=off runs one node and keeps the other's data"
}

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

CASES="split layout release off shared"
pids=()
for name in $CASES; do
	C=$RUN-$name
	docker volume create "$C" >/dev/null
	(trap - EXIT; t0=$SECONDS; "case_$name" > "$OUT/$name" 2>&1; rc=$?; echo "($((SECONDS - t0)) s)" >> "$OUT/$name"; exit $rc) &
	pids+=("$!")
done
status=0
i=0
for name in $CASES; do
	wait "${pids[$i]}" || status=1
	i=$((i + 1))
	echo "== $name"; cat "$OUT/$name"
done
[ $status = 0 ] && echo PASS
exit $status
