#!/usr/bin/env bash
set -euo pipefail
umask 077

state=$HOME/.local/state/jobbot-backup
cli=$HOME/.local/libexec/jobbot-jotta/jotta-cli
production=jobbot-sparkie-postgres-1
remote=Archive/job-bot/postgresql
stamp=$(date -u +%Y%m%dT%H%M%SZ)

main() {
  mkdir -p "$state"
  exec 9>"$state/backup.lock"
  flock -n 9 || exit 75
  test "$(docker_local info --format '{{.Name}}')" = spark-0774
  test "$(docker_local inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$production")" = jobbot-sparkie-final
  case "${1:-}" in
    backup) backup ;;
    restore-test) restore_test ;;
    *) printf 'Usage: %s backup|restore-test\n' "$0" >&2; exit 2 ;;
  esac
}

backup() (
  local name=jobbot-$stamp.dump archive tmp month
  archive=$state/$name
  tmp=$archive.partial
  cloud ls --json "$remote/daily" >/dev/null
  require_space "$(( $(database_bytes) + 10 * 1024 ** 3 ))"
  test ! -e "$archive" && test ! -e "$tmp"
  trap 'rm -f -- "$tmp"' EXIT
  docker_local exec "$production" sh -ec 'export PGPASSWORD="$POSTGRES_PASSWORD"; exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --lock-wait-timeout=5s -Fc --compress=zstd:6 --no-owner --no-acl' > "$tmp"
  test -s "$tmp"
  docker_local exec -i "$production" pg_restore --list < "$tmp" >/dev/null
  mv -- "$tmp" "$archive"
  trap - EXIT
  ( cd "$state" && sha256sum "$name" > "$name.sha256" )
  publish "$archive" "$remote/daily"
  publish "$archive.sha256" "$remote/daily"
  month=$(date -u +%Y-%m)
  if ! cloud ls --json "$remote/monthly/$month" 2>/dev/null | jq -e 'any(.Files[]?; .Name | test("^jobbot-.*[.]dump$"))' >/dev/null; then
    publish "$archive" "$remote/monthly/$month"
    publish "$archive.sha256" "$remote/monthly/$month"
  fi
  touch "$state/last-backup-success"
  rm -- "$archive" "$archive.sha256"
  printf 'Cloud backup verified: %s\n' "$name"
)

restore_test() (
  local listing name size stage archive expected actual image container volume ready=0
  listing=$(cloud ls --json "$remote/daily")
  read -r name size < <(jq -r '.Files | map(select(.Name | test("^jobbot-[0-9]{8}T[0-9]{6}Z[.]dump$"))) | max_by(.Modified) | [.Name, .Size] | @tsv' <<< "$listing")
  [[ "$name" =~ ^jobbot-[0-9]{8}T[0-9]{6}Z[.]dump$ && "$size" =~ ^[0-9]+$ ]]
  require_space "$(( 2 * $(database_bytes) + size + 10 * 1024 ** 3 ))"
  stage=$(mktemp -d "$state/restore.XXXXXXXX")
  archive=$stage/$name
  container=jobbot-offsite-restore-$stamp
  volume=$container
  trap 'docker_local rm -f "$container" >/dev/null 2>&1 || true; docker_local volume rm "$volume" >/dev/null 2>&1 || true; rm -f -- "$archive" "$archive.sha256"; rmdir -- "$stage"' EXIT
  cloud download -O "$remote/daily/$name" > "$archive"
  cloud download -O "$remote/daily/$name.sha256" > "$archive.sha256"
  read -r expected _ < "$archive.sha256"
  actual=$(sha256sum "$archive" | cut -d ' ' -f1)
  test "$expected" = "$actual"
  test "$(stat -c %s "$archive")" = "$size"
  image=$(docker_local inspect --format '{{.Image}}' "$production")
  docker_local volume create "$volume" >/dev/null
  docker_local run -d --name "$container" --network none \
    --env POSTGRES_DB=restore_test --env POSTGRES_HOST_AUTH_METHOD=trust \
    --mount "type=volume,source=$volume,target=/var/lib/postgresql/data" \
    --mount "type=bind,source=$archive,target=/restore.dump,readonly" "$image" >/dev/null
  for _ in {1..30}; do
    if docker_local exec "$container" pg_isready -h 127.0.0.1 -U postgres -d restore_test >/dev/null; then ready=1; break; fi
    sleep 2
  done
  test "$ready" = 1
  docker_local exec "$container" pg_restore --exit-on-error --jobs=4 --no-owner --no-acl -U postgres -d restore_test /restore.dump
  test "$(docker_local exec "$container" psql -XAt -v ON_ERROR_STOP=1 -U postgres -d restore_test -c "SELECT (SELECT count(*) FROM job_ads) >= 500000 AND to_regclass('public.users') IS NOT NULL AND to_regclass('public.digest_deliveries') IS NOT NULL AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.job_ads'::regclass AND attname='embedding' AND NOT attisdropped AND format_type(atttypid, atttypmod)='vector(1024)' AND col_description(attrelid, attnum)='job-bot:qwen-full-context-v1') AND NOT EXISTS (SELECT 1 FROM pg_index WHERE NOT indisvalid)")" = t
  docker_local rm -f "$container" >/dev/null
  docker_local volume rm "$volume" >/dev/null
  trap - EXIT
  rm -- "$archive" "$archive.sha256"
  rmdir -- "$stage"
  touch "$state/last-restore-success"
  printf 'Independent cloud restore verified: %s\n' "$name"
)

publish() {
  local file=$1 parent=$2 name size digest
  name=$(basename "$file")
  size=$(stat -c %s "$file")
  digest=$(md5sum "$file" | cut -d ' ' -f1)
  cloud archive "$file" --remote="${parent#Archive/}/$name" --nogui
  for _ in {1..6}; do
    if cloud ls --json "$parent" | jq -e --arg name "$name" --argjson size "$size" --arg digest "$digest" 'any(.Files[]?; .Name == $name and .Size == $size and (.Checksum | ascii_downcase) == $digest)' >/dev/null; then return; fi
    sleep 5
  done
  printf 'Cloud verification failed; retained %s\n' "$file" >&2
  return 1
}

require_space() {
  test "$(df -B1 --output=avail "$state" | tail -1 | tr -d ' ')" -ge "$1"
}

database_bytes() {
  docker_local exec "$production" sh -ec 'export PGPASSWORD="$POSTGRES_PASSWORD"; exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT pg_database_size(current_database())"'
}

cloud() {
  "$cli" "$@"
}

docker_local() {
  env -u DOCKER_CONTEXT docker --host unix:///var/run/docker.sock "$@"
}

main "$@"
