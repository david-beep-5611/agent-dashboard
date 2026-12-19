#!/usr/bin/env sh
# Opens the dashboard (new card UI) in the default browser.
# Starts the production server in the background first if it is not running,
# rebuilding when sources are newer than the last build.
set -eu

cd "$(dirname "$0")/.."

# Desktop launchers do not load the shell profile, so nvm's node may be missing.
if ! command -v node >/dev/null 2>&1 && [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
fi

HOST="${AGENT_MONITOR_HOST:-127.0.0.1}"
PORT="${AGENT_MONITOR_PORT:-8787}"
URL="http://${HOST}:${PORT}/?ui=argo"
PID_FILE=".agent-monitor/agent-monitor-${PORT}.pid"
LOG_FILE="app.log"

is_up() {
  node -e "fetch('http://${HOST}:${PORT}/api/snapshot').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
}

notify() {
  command -v notify-send >/dev/null 2>&1 && notify-send "Agent Dashboard" "$1" || true
  echo "$1"
}

if ! is_up; then
  stamp="apps/web/dist/index.html"
  if [ ! -f "$stamp" ] || [ ! -f apps/server/dist/index.js ] \
    || [ -n "$(find apps/web/src apps/web/index.html apps/server/src packages/shared/src -newer "$stamp" -print -quit 2>/dev/null)" ]; then
    notify "Building dashboard..."
    npm run build >> "$LOG_FILE" 2>&1 || { notify "Build failed, see $(pwd)/$LOG_FILE"; exit 1; }
  fi

  mkdir -p .agent-monitor
  printf '\n[%s] starting Agent Monitor on port %s (launcher)\n' "$(date -Iseconds)" "$PORT" >> "$LOG_FILE"
  if command -v setsid >/dev/null 2>&1; then
    setsid sh -c "exec node apps/server/dist/index.js </dev/null >> '$LOG_FILE' 2>&1" &
  else
    nohup sh -c "exec node apps/server/dist/index.js </dev/null >> '$LOG_FILE' 2>&1" >/dev/null 2>&1 &
  fi
  echo "$!" > "$PID_FILE"

  i=0
  until is_up; do
    i=$((i + 1))
    if [ "$i" -ge 50 ]; then
      notify "Server did not start, see $(pwd)/$LOG_FILE"
      exit 1
    fi
    sleep 0.2
  done
fi

xdg-open "$URL" >/dev/null 2>&1 &
