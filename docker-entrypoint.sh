#!/bin/sh
set -eu
cd /app/server

mkdir -p /app/server/uploads/avatars /app/server/uploads/mail-inline /app/server/runtime-config

can_run_as_node() {
    command -v su-exec >/dev/null 2>&1 || return 1
    su-exec node sh -lc 'test -w /app/server/uploads && test -w /app/server/runtime-config && (! test -e /app/server/.env || test -r /app/server/.env) && (! test -e /app/server/runtime-config/ai-config.json || test -r /app/server/runtime-config/ai-config.json)' >/dev/null 2>&1
}

strict=${REQUIRE_NON_ROOT_NODE:-false}
case "$strict" in true|false) ;; *) echo '[Entrypoint] Invalid REQUIRE_NON_ROOT_NODE' >&2; exit 2;; esac
if can_run_as_node; then
    mode=node
else
    echo '[Entrypoint] Node cannot access required mounts. Check ownership and permissions.' >&2
    if [ "$strict" = true ] || [ "$#" -gt 0 ]; then exit 1; fi
    echo '[Entrypoint] WARNING: legacy mount compatibility enabled. Using container default user.' >&2
    mode=legacy
fi

if [ "$#" -gt 0 ]; then
    [ "$1" = --check-permissions ] || exit 2
    echo 'Mount permissions OK for node'
    exit 0
fi

case "${PROCESS_ROLE:-all}" in
    worker) MAIL_WORKER_BOOT=$(node -p 'require("node:crypto").randomUUID()'); export MAIL_WORKER_BOOT ;;
    all|web) ;;
    *) echo '[Entrypoint] Invalid PROCESS_ROLE (expected all, web, or worker)' >&2; exit 2 ;;
esac

auto_migrate=${AUTO_MIGRATE:-true}
case "$auto_migrate" in
    true|false) ;;
    *) echo '[Entrypoint] Invalid AUTO_MIGRATE (expected true or false)' >&2; exit 2 ;;
esac

# Run idempotent PostgreSQL migrations before starting the server.
# Fail fast and exit non-zero on migration error (no silent restart loop).
if [ "$auto_migrate" = true ] && [ "${PROCESS_ROLE:-all}" != web ]; then
    echo '[Entrypoint] Running database migrations (AUTO_MIGRATE=true)...'
    if [ "$mode" = node ]; then
        if ! su-exec node node scripts/migrate.js --apply; then
            echo '[Entrypoint] ERROR: Database migration failed. Fix the database/configuration error and restart.' >&2
            exit 1
        fi
    else
        if ! node scripts/migrate.js --apply; then
            echo '[Entrypoint] ERROR: Database migration failed. Fix the database/configuration error and restart.' >&2
            exit 1
        fi
    fi
fi

node_pid=''
nginx_pid=''
alive() { [ -n "$1" ] && kill -0 "$1" 2>/dev/null; }
stop_child() {
    pid=$1
    [ -n "$pid" ] || return 0
    kill -"$2" "$pid" 2>/dev/null || :
    left=$3
    while alive "$pid" && [ "$left" -gt 0 ]; do
        sleep 1
        left=$((left - 1))
    done
    if alive "$pid"; then kill -KILL "$pid" 2>/dev/null || :; fi
    wait "$pid" 2>/dev/null || :
}
finish() {
    trap '' INT TERM
    stop_child "$nginx_pid" QUIT 8
    stop_child "$node_pid" TERM 14
    exit "$1"
}
trap 'finish 0' INT TERM

if [ "$mode" = node ]; then
    su-exec node node index.js &
else
    node index.js &
fi
node_pid=$!

if [ "${PROCESS_ROLE:-all}" = worker ]; then
    printf '%s\n' "$node_pid" >/tmp/mail-worker.pid
    printf '%s\n' "$MAIL_WORKER_BOOT" >/tmp/mail-worker.boot
    left=90
    while alive "$node_pid"; do
        if node scripts/check-runtime-health.js "$node_pid"; then left=2
        elif [ "$left" -le 0 ]; then break
        else left=$((left - 1)); fi
        sleep 2
    done
    echo '[Entrypoint] Worker exited or unhealthy' >&2
    finish 1
fi

left=90
until wget -T 1 -t 1 --spider -q http://127.0.0.1:3001/api/ready; do
    if ! alive "$node_pid" || [ "$left" -le 0 ]; then
        echo '[Entrypoint] Backend startup failed' >&2
        finish 1
    fi
    sleep 1
    left=$((left - 1))
done

nginx -g 'daemon off;' &
nginx_pid=$!
while alive "$node_pid" && alive "$nginx_pid"; do sleep 1; done
echo '[Entrypoint] Critical child exited unexpectedly' >&2
finish 1
