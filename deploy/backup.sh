#!/usr/bin/env bash
set -euo pipefail
umask 077
case $1 in dev|stage|prod) ;; *) exit 2;; esac
cd "/etc/earth/$1"
[[ -f initialized ]] || exit 0
if [[ ${2:-} != before ]]; then
  exec 9>release.lock
  flock -w 420 9
fi
dir="/var/backups/earth/$1"
mkdir -p "$dir"
name="${2:-daily}-$(date -u +%Y%m%dT%H%M%S%N).sqlite"
id=$(docker compose -p "earth-$1" ps -aq backend)
image=$(docker inspect -f '{{.Image}}' "$id")
# Expose only a new staging directory to the snapshot process.
tmp=$(mktemp -d "$dir/.backup.XXXXXXXX")
chown 1000:1000 "$tmp"
docker run --rm --network none --volumes-from "$id" --mount "type=bind,src=$tmp,dst=/backup" \
  --user 1000:1000 --entrypoint node "$image" scripts/snapshot.mjs backup /app/data/trips.sqlite "/backup/$name"
test -s "$tmp/$name" && test ! -L "$tmp/$name" || exit 1
mv "$tmp/$name" "$dir/"
rmdir "$tmp"
find "$dir" -maxdepth 1 -type f -name '*.sqlite' -mtime +7 -delete
