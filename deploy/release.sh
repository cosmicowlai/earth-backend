#!/usr/bin/env bash
# Forced SSH command. The only input accepted from CI is an image digest.
set -euo pipefail
umask 077
case $1 in dev|stage|prod) ;; *) exit 2;; esac
case $2 in backend|frontend) ;; *) exit 2;; esac
cd "/etc/earth/$1"
exec 9>release.lock
flock -w 420 9
IFS= read -r -t 15 digest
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
  curl --fail --silent --show-error --max-time 10 --retry 3 --retry-delay 2 \
    --resolve "$1:443:127.0.0.1" "https://$1$2"
}
if [[ $2 == backend ]]; then
  for host in "$domain" "api.$domain"; do
    probe "$host" /api/health/ready | grep -F '"ready"' >/dev/null
  done
else
  probe "$domain" / | grep -i '<!doctype html' >/dev/null
fi
sed -i "/^${2^^}_IMAGE=/d" .env
echo "${2^^}_IMAGE=$image" >> .env
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$2" "$digest" >> releases
echo "Healthy: earth-$1 $2 $digest"
