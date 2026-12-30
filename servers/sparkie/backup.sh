#!/bin/sh
set -eu
umask 077
root="$HOME/.config/sparkie"
destination="$HOME/.local/state/sparkie/backups"
mkdir -p "$destination"
exec 9>"$destination/.lock"
flock -n 9 || exit 0
for volume in euroeval-api-caddy-data euroeval-api-caddy-config; do
  docker volume inspect "$volume" >/dev/null
done
stage=$(mktemp -d "$destination/.snapshot.XXXXXX")
trap 'rm -rf "$stage"' EXIT HUP INT TERM
docker compose --env-file "$root/umami/runtime.env" -f "$root/umami/compose.yaml" exec -T db pg_dump -U umami -d umami -Fc >"$stage/umami.dump"
docker compose --env-file "$root/umami/runtime.env" -f "$root/umami/compose.yaml" exec -T db pg_restore --list <"$stage/umami.dump" >/dev/null
tar -czf "$stage/deployment.tar.gz" -C "$root" ingress umami backup.sh
docker run --rm --network none --read-only --entrypoint tar -v euroeval-api-caddy-data:/data:ro -v euroeval-api-caddy-config:/config:ro postgres@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 -czf - -C / data config >"$stage/caddy.tar.gz"
(cd "$stage" && sha256sum umami.dump deployment.tar.gz caddy.tar.gz >SHA256SUMS)
name=$(date -u +%Y%m%dT%H%M%SZ)-$$
mv "$stage" "$destination/$name"
trap - EXIT HUP INT TERM
ls -1dt "$destination"/20* | tail -n +15 | while IFS= read -r old; do
  case "$old" in "$destination"/20*) rm -rf -- "$old" ;; esac
done
printf '%s Backup complete: %s\n' "$(date -u +%FT%TZ)" "$name"
