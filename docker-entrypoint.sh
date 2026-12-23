#!/bin/sh
# The container starts as root, because a new hostPath volume belongs to root.
# This script gives /data and $HOME to the "node" user, and then starts the
# server as "node". The server and the agent commands never run as root.
set -eu

mkdir -p "$HOME"
chown node:node /data "$HOME"

# Each session thread has a lock file with the PID of the server that holds it
# (thread-lock.js of @mastra/code-sdk). The server does not remove its locks
# when it stops. In a new container, another process can have the same PID, so
# Factory takes an old lock for a live one: the runs that a restart stopped then
# fail with "Thread ... is locked by another process". Before the server starts,
# no process of this container holds a lock, so every lock file here is stale.
# This is safe only because the deployment uses the strategy Recreate: the old
# pod stops before this one starts, so no other server shares /data.
locks_dir="${MASTRA_APP_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mastracode}/locks"
if [ -d "$locks_dir" ]; then
  stale=$(find "$locks_dir" -maxdepth 1 -name '*.lock' -type f | wc -l | tr -d ' ')
  find "$locks_dir" -maxdepth 1 -name '*.lock' -type f -delete
  echo "[factory-entrypoint] Deleted ${stale} stale thread locks in ${locks_dir}."
fi

exec setpriv --reuid=node --regid=node --init-groups -- "$@"
