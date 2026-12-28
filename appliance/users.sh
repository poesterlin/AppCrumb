# shellcheck shell=bash
# The appliance's users, sourced by run.sh and start.sh (bash).
#
#   s3      VersityGW         /data/s3
#   celld   the celld node    /data/celld       runs the apps' code
#   s3_isolated, celld_isolated   the same again, for the apps that run isolated:
#           /data/s3-isolated, /data/celld-isolated
#   hamstr  Hamstr, tailscaled  /data/hamstr, /data/tailscale
#   names   the names agent   /data/names, /data/tls (caddy may read tls)
#   caddy   Caddy             /data/caddy
#   root    the supervisor    /data, secrets.env, options.json
#
# So code that breaks out of celld finds none of the other services' files,
# environment or memory. The uids are fixed (Dockerfile): they are in backups.

log() { echo "appliance: $*" >&2; }

# Whether this container may do it: the capabilities (all in Docker's and Home
# Assistant's default set), and a /data that accepts other owners (some network
# storage does not).
can_separate() {
	local caps bit probe owner
	caps=$((16#$(sed -n 's/^CapEff:[[:space:]]*//p' /proc/self/status)))
	# CHOWN, DAC_OVERRIDE, FOWNER, KILL, SETGID, SETUID
	for bit in 0 1 3 5 6 7; do
		(( caps >> bit & 1 )) || { log "missing Linux capability $bit"; return 1; }
	done
	probe=$(mktemp /data/.owner-XXXXXX 2>/dev/null) || { log "root cannot write to /data"; return 1; }
	chown s3:caddy "$probe" 2>/dev/null || true
	owner=$(stat -c %U:%G "$probe")
	rm -f "$probe"
	[ "$owner" = s3:caddy ] || { log "/data does not accept file owners"; return 1; }
}

# own <dir> <user> <group> <mode>: create it, or hand it over with everything in
# it. The directory itself changes last, so an interrupted run starts over.
own() {
	mkdir -p "$1"
	if [ "$(stat -c %U:%G "$1")" != "$2:$3" ]; then
		log "giving $1 to $2"
		find "$1" -mindepth 1 \( ! -user "$2" -o ! -group "$3" \) -exec chown -h "$2:$3" {} +
		chown "$2:$3" "$1"
	fi
	chmod "$4" "$1"
}

# /data itself first: an older image sees that it is not uid 10001's and takes
# everything back, so going back a version works too.
separate_data() {
	local file
	chown root:root /data
	chmod 711 /data
	for file in /data/secrets.env /data/secrets.env.tmp /data/options.json; do
		[ -f "$file" ] || continue
		chown -h root:root "$file"
		chmod 600 "$file"
	done
	own /data/s3 s3 s3 700
	own /data/celld celld celld 700
	own /data/s3-isolated s3_isolated s3_isolated 700
	own /data/celld-isolated celld_isolated celld_isolated 700
	own /data/hamstr hamstr hamstr 700
	own /data/tailscale hamstr hamstr 700
	own /data/names names names 700
	own /data/caddy caddy caddy 700
	# The agent writes the certificate; setgid makes new files caddy's group.
	own /data/tls names caddy 2750
	find /data/tls -type f -exec chmod 640 {} +
}

# Sockets and temporary files: one private directory per service. World-readable
# at the top only for caddy.env (no secrets).
make_run_dir() {
	local user
	rm -rf "$RUN_DIR"
	mkdir -m 711 "$RUN_DIR"
	for user in s3 celld s3_isolated celld_isolated hamstr names caddy; do
		mkdir -m 700 "$RUN_DIR/$user"
		[ "$SEPARATE_USERS" != 1 ] || chown "$user:$user" "$RUN_DIR/$user"
	done
	# Caddy's admin socket: the names agent reloads Caddy after a renewal.
	mkdir -m 700 "$RUN_DIR/caddy-admin"
	if [ "$SEPARATE_USERS" = 1 ]; then
		chown caddy:names "$RUN_DIR/caddy-admin"
		chmod 2750 "$RUN_DIR/caddy-admin"
	fi
}

# keep_env <regex>: unexport every variable except these and the usual ones. Each
# service gets what it needs, not the other services' secrets. (Unsetting,
# rather than `env NAME=value`, keeps the values out of `ps`.)
keep_env() {
	local name common='PATH|LANG|LC_.*|TZ|NODE_.*|SSL_CERT_(FILE|DIR)|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|GO(DEBUG|MEMLIMIT|MAXPROCS)'
	for name in $(compgen -e); do
		# shellcheck disable=SC2163 # the variable it names
		[[ $name =~ ^($common|$1)$ ]] || export -n "$name"
	done
}

# exec_connect_only <user> <ports> <command...>: exec_as, and only these TCP ports can
# be connected to. Without LIMIT_CONNECTIONS=1 (the kernel can't): exec_as.
exec_connect_only() {
	local user=$1 ports=$2
	shift 2
	[ "$LIMIT_CONNECTIONS" = 1 ] || exec_as "$user" "$@"
	exec_as "$user" perl /app/connect-only.pl "$ports" "$@"
}

# exec_as <user> <command...>: become that user for good and run the command.
# Caddy's binary may bind ports below 1024 (a file capability, for HTTP_PORT=80 on
# the host's network), which no-new-privs would take away.
exec_as() {
	local user=$1 nnp=--no-new-privs
	shift
	[ "$user" != caddy ] || nnp=
	export HOME="$RUN_DIR/$user" TMPDIR="$RUN_DIR/$user"
	[ "$SEPARATE_USERS" = 1 ] || exec "$@"
	exec setpriv --reuid="$(id -u "$user")" --regid="$(id -g "$user")" --clear-groups --inh-caps=-all $nnp "$@"
}
