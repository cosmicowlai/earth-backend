#!/usr/bin/env bash
# Read-only inventory. Run over SSH as the intended deploy account, without sudo.
# Avoid printing environment variables, container configuration or key material.
set -u
section() { printf '\n--- %s ---\n' "$1"; }
section 'Host and account'
grep '^PRETTY_NAME=' /etc/os-release
uname -m
id -un
printf 'Current SSH server port: %s\n' "${SSH_CONNECTION##* }"
printf 'CPUs: '; nproc
free -h
df -h /
section 'Web and deployment listeners'
ss -lnt | awk 'NR == 1 || $4 ~ /:(80|443|2019|3000|3101|3102|3103|8080|8443)$/'
section 'Active host services'
for service in nginx apache2 caddy docker traefik haproxy ufw firewalld; do
  if systemctl is-active --quiet "$service"; then echo "$service"; fi
done
section 'Docker and Compose'
if command -v docker >/dev/null; then
  docker --version
  docker compose version
  if docker info >/dev/null 2>&1; then
    docker version --format 'Engine {{.Server.Version}}'
    docker compose ls --format json 2>/dev/null | python3 -c 'import json,sys; print("Compose projects:",len(json.load(sys.stdin)))' 2>/dev/null || true
    docker ps --format '{{.Image}}' | awk 'BEGIN{n=0} {n++} END {print "Running containers:", n}'
    docker ps --format '{{.Image}}' | grep -Eio 'nginx|traefik|caddy|coolify|haproxy|apache|httpd|portainer|dokploy' | sort -u
  else
    echo 'Docker daemon unavailable to this account'
  fi
else
  echo 'Docker CLI missing'
fi
section 'GitHub registry connectivity'
curl -sS --max-time 8 -o /dev/null -w 'ghcr.io HTTP %{http_code} (401 is expected)\n' https://ghcr.io/v2/
