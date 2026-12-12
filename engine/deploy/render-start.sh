#!/usr/bin/env bash
# Render start command: migrate, then run the Engine (gunicorn) and the RQ worker side by side in
# one container and supervise both. Local Docker Compose does not use this script; it runs the
# same image with separate migrate/engine/worker services (docs/deployment-render.md).
#
#   bash deploy/render-start.sh
#
# Behaviour:
# - The schema migration runs first, over MIGRATION_DATABASE_URL (a direct, non-pooled
#   connection: the migration lock is a session-level advisory lock) or DATABASE_URL when unset.
#   A failed migration or invalid configuration exits non-zero before anything is served.
# - If either process exits for any reason, the other is stopped and the container exits
#   non-zero, so Render restarts it instead of running half a system.
# - SIGTERM/SIGINT (Render stop or redeploy) is forwarded to both; whatever is still running
#   after SHUTDOWN_TIMEOUT seconds is killed, so shutdown ends within Render's grace period.
# No connection string or secret is printed.
set -Eeuo pipefail

: "${PORT:?PORT must be set (Render provides it)}"
: "${DATABASE_URL:?DATABASE_URL must be set}"

THREADS="${GUNICORN_THREADS:-25}"
SHUTDOWN_TIMEOUT="${SHUTDOWN_TIMEOUT:-25}"
# Fewer glibc malloc arenas: a large saving for a threaded process under a 512 MB limit.
export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"

log() { echo "[render-start] $*"; }

pids=()
stopping=0

stop_all() {
  local pid
  for pid in "${pids[@]}"; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  local waited=0
  while [ "$waited" -lt "$SHUTDOWN_TIMEOUT" ]; do
    local alive=0
    for pid in "${pids[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then alive=1; fi
    done
    [ "$alive" -eq 0 ] && return 0
    sleep 1
    waited=$((waited + 1))
  done
  log "processes still running after ${SHUTDOWN_TIMEOUT}s; killing them"
  for pid in "${pids[@]}"; do
    kill -KILL "$pid" 2>/dev/null || true
  done
}

# shellcheck disable=SC2329  # invoked by the trap below
on_signal() {
  stopping=1
  log "termination requested; stopping engine and worker"
}
trap on_signal TERM INT

# Runs in the background so a stop request can interrupt it (PostgreSQL rolls the DDL back).
log "applying database migrations"
DATABASE_URL="${MIGRATION_DATABASE_URL:-$DATABASE_URL}" flask --app wsgi schema upgrade &
pids=("$!")
migrate_status=0
wait "${pids[0]}" || migrate_status=$?
if [ "$stopping" -eq 1 ]; then
  stop_all
  exit 0
fi
if [ "$migrate_status" -ne 0 ]; then
  log "migration failed (status ${migrate_status}); not starting engine and worker"
  exit "$migrate_status"
fi
pids=()

# One gunicorn worker (Socket.IO needs sticky sessions, D4); each WebSocket holds one thread.
gunicorn -k gthread -w 1 --threads "$THREADS" -b "0.0.0.0:${PORT}" \
  --graceful-timeout 20 --worker-tmp-dir /dev/shm wsgi:app &
pids+=("$!")
log "engine started on port ${PORT} (pid $!, ${THREADS} threads)"

python worker.py &
pids+=("$!")
log "worker started (pid $!)"

# Returns when the first child exits, or early when a trapped signal arrives.
status=0
wait -n || status=$?

if [ "$stopping" -eq 1 ]; then
  stop_all
  wait || true
  log "stopped"
  exit 0
fi

log "a process exited unexpectedly (status ${status}); stopping the other one"
stop_all
wait || true
exit "$(( status == 0 ? 1 : status ))"
