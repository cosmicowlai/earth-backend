#!/usr/bin/env bash
# Read-only. Prints directive counts, never raw configuration or certificate paths.
set -u
echo 'Candidate ports in use (empty is good)'
ss -H -lnt | awk '$4 ~ /:(310[123]|320[123])$/ {print $4}'
echo 'Nginx configuration'
if [[ $EUID != 0 ]]; then
  echo 'Run via sudo bash for the active Nginx configuration check.'
  exit 1
fi
set -o pipefail
nginx -T 2>/dev/null | awk '
  /^[[:space:]]*include[[:space:]]/ && /sites-enabled\// {sites=1}
  /^[[:space:]]*include[[:space:]]/ && /conf\.d\// {conf=1}
  /^[[:space:]]*ssl_certificate[[:space:]]/ {certs++; if (/letsencrypt/) le++}
  /^[[:space:]]*server_name[[:space:]]/ {servers++}
  /^[[:space:]]*proxy_pass[[:space:]]/ && /:3000([^0-9]|$)/ {port++}
  END {
    printf "sites-enabled include: %s, conf.d include: %s\n", sites?"yes":"no", conf?"yes":"no"
    printf "server_name directives: %d, proxies to port 3000: %d\n", servers, port
    printf "certificate directives: %d, Let’s Encrypt paths: %d\n", certs, le
  }' || { echo 'Nginx check failed. Run sudo nginx -t on the server.'; exit 1; }
if command -v certbot >/dev/null; then certbot --version; else echo 'Certbot not on PATH'; fi
systemctl list-timers --all --no-legend | awk '/certbot|acme/ {print "Certificate timer:", $(NF-1)}'
echo 'UFW status and matching standard rules'
ufw status | awk '/^Status:/ {print} /^(22|80|443)([^0-9]|$)|^(OpenSSH|Nginx)/ {for(i=1;i<=NF;i++) if($i ~ /^(ALLOW|DENY|REJECT|LIMIT)$/) print $1, $i}'
