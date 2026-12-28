#!/bin/sh
# The container's healthcheck: the celld nodes, Hamstr and Caddy each answer.
. /app/ports.env
curl -fsS -o /dev/null "http://127.0.0.1:$CELLD_PORT/.well-known/celld/health" \
	&& { [ ! -e "$RUN_DIR/isolated" ] || curl -fsS -o /dev/null "http://127.0.0.1:$ISOLATED_CELLD_PORT/.well-known/celld/health"; } \
	&& curl -fsS -o /dev/null "http://127.0.0.1:$HAMSTR_PORT/api/health" \
	&& curl -fsS -o /dev/null "http://127.0.0.1:$HEALTH_PORT/"
