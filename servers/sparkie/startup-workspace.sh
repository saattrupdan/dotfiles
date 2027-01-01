#!/usr/bin/env bash
set -euo pipefail
umask 077

workspace=sparkie
models=$HOME/model-servers

wait_for() {
  local deadline=$((SECONDS + $1))
  shift
  while (( SECONDS < deadline )); do
    if "$@" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  printf 'Readiness check timed out: %s\n' "$*" >&2
  return 1
}

container_running() {
  test "$(docker inspect -f '{{.State.Running}}' "$1")" = true
}

ready() {
  curl -fsS --max-time 2 "$1" >/dev/null
}

port_open() {
  ss -H -ltn "sport = :$1" | awk -v port="$1" '
    $4 == "127.0.0.1:" port || $4 == "0.0.0.0:" port || $4 == "*:" port || $4 == "[::]:" port {found=1}
    END {exit !found}
  '
}

window_exists() {
  tmux list-windows -t "=$workspace" -F '#{window_name}' | grep -Fxq "$1"
}

window() {
  local name=$1 cwd=$2 legacy=$3 id command
  shift 3
  if window_exists "$name"; then return; fi
  if [[ -n "$legacy" ]] && tmux has-session -t "=$legacy" 2>/dev/null; then
    id=$(tmux list-windows -t "=$legacy" -F '#{window_id}')
    [[ "$id" =~ ^@[0-9]+$ ]] || return 1
    tmux link-window -d -s "$id" -t "$workspace:" || return
    tmux rename-window -t "$id" "$name" || return
    return
  fi
  id=$(tmux new-window -d -P -F '#{pane_id}' -t "$workspace:" -c "$cwd" -n "$name") || return
  tmux set-window-option -t "$id" automatic-rename off || return
  printf -v command '%q ' "$@"
  tmux send-keys -t "$id" -l "$command" || return
  tmux send-keys -t "$id" Enter
}

model() {
  local name=$1 legacy=$2 container=$3 port=$4 path=$5
  shift 5
  if [[ -n "$legacy" ]] && tmux has-session -t "=$legacy" 2>/dev/null; then
    window "$name" "$models" "$legacy" "$@" || return
  elif [[ -n "$container" ]] && container_running "$container" 2>/dev/null; then
    window "$name" "$models" '' docker logs --tail 50 --follow "$container" || return
  elif ! window_exists "$name"; then
    if port_open "$port"; then
      printf 'Will not launch %s: port %s is already occupied.\n' "$name" "$port" >&2
      return 1
    fi
    window "$name" "$models" '' "$@" || return
  fi
  wait_for 120 ready "http://127.0.0.1:$port$path"
}

main() {
  local failed=0 newly_created= startup_pid
  flock -n 9 || exit 75
  wait_for 90 docker info || return
  if ! tmux has-session -t "=$workspace" 2>/dev/null; then
    newly_created=$(systemd-run --user --scope --quiet tmux new-session -d -P -F '#{window_id}' -s "$workspace" -n startup -c "$HOME" 9>&-)
  fi

  wait_for 60 container_running jobbot-sparkie-api-1 && \
    window job-bot "$HOME/.config/sparkie/jobbot/repository" '' docker logs --tail 50 --follow jobbot-sparkie-api-1 || failed=1
  wait_for 60 container_running euroeval-api-api-1 && \
    window euroeval "$HOME/.config/euroeval/api-compose/deployment" '' docker logs --tail 50 --follow euroeval-api-api-1 || failed=1
  wait_for 60 container_running sparkie-personal-website-website-1 && \
    window personal-website "$HOME/.config/sparkie/personal-website" '' docker logs --tail 50 --follow sparkie-personal-website-website-1 || failed=1

  model job-bot-structuring model-job-bot-structuring-model jobbot-structuring-server-6562 30001 /v1/models \
    "$models/job-bot-structuring-model/start-server.sh" &&
  model job-bot-embedding jobbot-full-context-serving jobbot-embedding-qwen3-full-context-v1 30003 /v1/models \
    "$models/job-bot-embedding-full-context-model/start-server.sh" &&
  model job-bot-requirements model-job-bot-binary-requirements jobbot-binary-requirements-v1 30004 /v1/models \
    "$models/job-bot-binary-requirements/start-server.sh" || failed=1
  model kromoss model-kromoss kromoss 30006 /openapi.json "$models/kromoss/start.sh" || failed=1
  model model-router model-router '' 31000 /health "$models/router/router" --config "$models/router_config.toml" || failed=1
  window nvitop "$HOME" top "$HOME/.local/bin/uvx" nvitop || failed=1

  if [[ -n "$newly_created" ]] && window_exists job-bot; then
    startup_pid=$(tmux display-message -p -t "$newly_created" '#{pane_pid}')
    if [[ $(tmux list-sessions -F '#{session_name} #{session_attached}' | awk -v name="$workspace" '$1 == name {print $2}') == 0 ]] &&
      ! pgrep -P "$startup_pid" >/dev/null; then
      tmux select-window -t "$workspace:job-bot"
      tmux kill-window -t "$newly_created"
    fi
  fi
  return "$failed"
}

mkdir -p "$HOME/.local/state/sparkie"
main 9>"$HOME/.local/state/sparkie/startup-workspace.lock"
