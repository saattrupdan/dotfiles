#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$HOME/.config/sparkie
euroeval=$HOME/.config/euroeval
local_backups=$HOME/.local/state/sparkie/backups
state=$HOME/.local/state/sparkie/offsite
age=$HOME/.local/libexec/sparkie-age/age
jotta=$HOME/.local/libexec/jobbot-jotta/jotta-cli
remote=Archive/sparkie/shared-services/daily
redis=euroeval-api-redis-1

main() {
  mkdir -p "$state"
  exec 9>"$state/backup.lock"
  flock -n 9 || exit 75
  test -s "$root/recovery-recipient.txt"
  local image archive snapshot latest expected local_kib redis_kib available_kib
  image=$(docker inspect -f '{{.Image}}' "$redis")
  test "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$redis")" = euroeval-redis-data
  expected=$(TZ=Europe/Copenhagen date -d 'today 03:15' +%s)
  exec 8< "$local_backups/.lock"
  flock -sn 8 || { printf 'Local shared backup is still running.\n' >&2; exit 1; }
  latest=$(ls -1dt "$local_backups"/20*/ | sed -n '1p')
  snapshot=${latest%/}
  test "$(stat -c %Y "$snapshot/SHA256SUMS")" -ge "$expected" || { printf 'Today’s local shared backup has not completed.\n' >&2; exit 1; }
  (cd "$snapshot" && sha256sum --status -c SHA256SUMS)
  local_kib=$(du -sk "$snapshot" | cut -f1)
  redis_kib=$(docker exec "$redis" du -sk /data/appendonlydir | cut -f1)
  available_kib=$(df -Pk "$state" | awk 'END {print $4}')
  (( available_kib > 1048576 + 4 * (local_kib + redis_kib) )) || { printf 'Insufficient working disk space.\n' >&2; exit 1; }
  stage=$(mktemp -d "$state/.stage.XXXXXXXX")
  replay=${stage##*/}
  replay=sparkie-redis-backup-check-${replay#.stage.}
  trap cleanup EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  mkdir "$stage/redis"
  snapshot_redis "$image"
  printf '%s\n' "$image" > "$stage/redis-image"
  archive=$stage/sparkie-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age
  tar -czf - -C "$snapshot" umami.dump deployment.tar.gz caddy.tar.gz SHA256SUMS \
    -C "$stage" redis redis-image redis-SHA256SUMS \
    -C "$euroeval" api-compose/runtime.compose.json api-compose/deployment/compose.api.yaml redis-native/redis.conf \
    | "$age" -R "$root/recovery-recipient.txt" -o "$archive"
  flock -u 8
  (cd "$stage" && sha256sum "${archive##*/}" > "${archive##*/}.sha256")
  publish "$archive"
  publish "$archive.sha256"
  touch "$state/last-backup-success"
  printf 'Cloud backup verified: %s\n' "${archive##*/}"
}

snapshot_redis() {
  local image=$1 attempt
  for attempt in 1 2 3; do
    if redis_checksums > "$stage/redis-SHA256SUMS" \
      && docker exec "$redis" tar -cf - -C /data appendonlydir | tar -xf - -C "$stage/redis" \
      && (cd "$stage/redis/appendonlydir" && sha256sum --status -c "$stage/redis-SHA256SUMS") \
      && redis_checksums | cmp -s - "$stage/redis-SHA256SUMS"; then
      replay_redis "$image"
      return
    fi
    rm -f -- "$stage/redis/appendonlydir/"*
  done
  printf 'Redis AOF changed during snapshot; no offsite backup was published.\n' >&2
  return 1
}

replay_redis() {
  local image=$1 ready=0 attempt
  mkdir "$stage/replay"
  cp -R "$stage/redis/appendonlydir" "$stage/replay/"
  docker run -d --name "$replay" --label sparkie-restore=shared-backup-check --network none \
    --user "$(id -u):$(id -g)" --memory 1g --cpus 1 --mount "type=bind,source=$stage/replay,target=/data" \
    --entrypoint redis-server "$image" --dir /data --appendonly yes --save '' \
    --aof-load-truncated no --auto-aof-rewrite-percentage 0 --bind 127.0.0.1 >/dev/null
  for attempt in {1..30}; do
    if test "$(docker exec "$replay" redis-cli --raw ping 2>/dev/null)" = PONG; then ready=1; break; fi
    if test "$(docker inspect -f '{{.State.Running}}' "$replay")" != true; then break; fi
    sleep 1
  done
  if test "$ready" != 1; then printf 'Isolated Redis could not replay the backup.\n' >&2; return 1; fi
  docker rm -f "$replay" >/dev/null
}

redis_checksums() {
  docker exec "$redis" sh -ec 'cd /data/appendonlydir; test -s appendonly.aof.manifest; for f in *; do test -f "$f" && test ! -L "$f"; done; sha256sum -- *'
}

cleanup() {
  if test "$(docker inspect -f '{{index .Config.Labels "sparkie-restore"}}' "$replay" 2>/dev/null || true)" = shared-backup-check; then
    docker rm -f "$replay" >/dev/null || true
  fi
  case "$stage" in "$state"/.stage.*) find "$stage" -depth -delete ;; esac
}

publish() {
  local file=$1 name size digest attempt
  name=${file##*/}
  size=$(stat -c %s "$file")
  digest=$(md5sum "$file" | cut -d ' ' -f1)
  "$jotta" archive "$file" --remote="${remote#Archive/}/$name" --nogui </dev/null
  for attempt in 1 2 3 4 5 6; do
    if "$jotta" ls --json "$remote" | jq -e --arg name "$name" --argjson size "$size" --arg digest "$digest" 'any(.Files[]?; .Name == $name and .Size == $size and (.Checksum | ascii_downcase) == $digest)' >/dev/null; then
      return
    fi
    sleep 5
  done
  printf 'Cloud verification failed for %s\n' "$file" >&2
  return 1
}

main "$@"
