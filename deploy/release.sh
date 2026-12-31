#!/usr/bin/env bash
# Forced SSH command. Accept a digest or the fixed dev-only seed request.
set -euo pipefail
umask 077
case $1 in dev|stage|prod) ;; *) exit 2;; esac
case $2 in backend|frontend) ;; *) exit 2;; esac
cd "/etc/earth/$1"
exec 9>release.lock
flock -w 420 9
IFS= read -r -t 15 digest
if [[ $digest == seed-dev && $1 == dev && $2 == backend ]]; then
  test -f initialized
  grep -Fxq 'DOMAIN=dev.earth.cosmicowl.in' .env
  compose=(docker compose -p earth-dev)
  id=$("${compose[@]}" ps -q backend)
  image=$(docker inspect -f '{{.Image}}' "$id")
  volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Name}}{{end}}{{end}}' "$id")
  [[ $volume == earth-dev_data ]] || { echo 'Unexpected dev volume'; exit 1; }
  docker exec "$id" test -f dist/demo/hosted-seed.js || { echo 'Deploy the updated dev backend first'; exit 1; }
  "${compose[@]}" stop backend
  trap 'docker start "$id" >/dev/null' EXIT
  /usr/local/sbin/earth-backup dev before
  docker run --rm --network none --user 1000:1000 --security-opt no-new-privileges \
    --mount "type=volume,src=$volume,dst=/app/data" -e NODE_ENV=development -e EARTH_SEED_TARGET=earth-dev \
    --entrypoint node "$image" dist/demo/hosted-seed.js
  docker start "$id" >/dev/null
  trap - EXIT
  curl -fsS --max-time 5 --retry 20 --retry-delay 2 --retry-connrefused \
    http://127.0.0.1:3101/api/health/ready | grep -F '"ready"'
  exit 0
fi
[[ $digest =~ ^sha256:[a-f0-9]{64}$ ]] || exit 2
image="ghcr.io/cosmicowlai/earth-$2@$digest"
compose=(docker compose -p "earth-$1")
docker pull "$image"
export "${2^^}_IMAGE=$image"
if [[ $2 == backend ]]; then
  for key in BETTER_AUTH_SECRET AUTH_PHONE_IDENTITY_SECRET AUTH_FROM_EMAIL BREVO_API_KEY MSG91_AUTH_KEY MSG91_AUTH_TEMPLATE_ID; do
    grep -q "^$key=." api.env || { echo "Missing $key"; exit 1; }
  done
  if [[ -e initialized ]]; then
    # Stop writes before taking the verified migration backup.
    "${compose[@]}" stop backend
    if ! /usr/local/sbin/earth-backup "$1" before; then
      "${compose[@]}" start backend
      exit 1
    fi
  else
    REQUIRE_DB=false "${compose[@]}" up --no-deps -d --wait --wait-timeout 120 backend
    touch initialized
  fi
fi
if ! "${compose[@]}" up --no-deps -d --wait --wait-timeout 120 "$2"; then
  echo "Failed health check. Review earth-$1 $2 logs and release history." >&2
  exit 1
fi
# Validate the actual HTTPS vhost, including the certificate and Nginx upstream.
domain=$(sed -n 's/^DOMAIN=//p' .env)
probe() {
  printf 'Checking https://%s%s via local Nginx\n' "$1" "$2" >&2
  curl --fail --silent --show-error --max-time 10 --retry 3 --retry-delay 2 \
    --resolve "$1:443:127.0.0.1" "https://$1$2"
}
if [[ $2 == backend ]]; then
  probe "$domain" /api/health/ready | grep -F '"ready"' >/dev/null
  probe "api.$domain" /health/ready | grep -F '"ready"' >/dev/null
else
  probe "$domain" / | grep -i '<!doctype html' >/dev/null
fi
sed -i "/^${2^^}_IMAGE=/d" .env
echo "${2^^}_IMAGE=$image" >> .env
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$2" "$digest" >> releases
echo "Healthy: earth-$1 $2 $digest"
