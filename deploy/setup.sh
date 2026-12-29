#!/usr/bin/env bash
# Execute as root on the VPS. With one email argument, configure all three environments.
set -euo pipefail
cd "$(dirname "$0")"
umask 022
[[ $EUID == 0 ]] || { echo 'Use sudo'; exit 1; }
if [[ $# == 1 && $1 == *@*.* ]]; then
  for envname in dev stage prod; do
    bash ./setup.sh "$envname" "$1"
  done
  exit 0
fi
case ${1:-} in
  dev) n=1; domain=dev.earth.cosmicowl.in ;;
  stage) n=2; domain=stage.earth.cosmicowl.in ;;
  prod) n=3; domain=earth.cosmicowl.in ;;
  *) echo 'Usage: sudo bash deploy/setup.sh [dev|stage|prod] EMAIL'; exit 2 ;;
esac
envname=$1 email=${2:-}
[[ $domain =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ && $domain != *.example.com && $email == *@*.* ]] || exit 2
dir=/etc/earth/$envname
site=/etc/nginx/sites-available/earth-$envname
link=/etc/nginx/sites-enabled/earth-$envname
api=310$n web=320$n
if [[ ! -e $dir/.env ]]; then
  [[ ! -e $site && ! -L $link && ! -e /etc/letsencrypt/live/$domain ]]
  if [[ -n $(ss -H -lnt "( sport = :$api or sport = :$web )") ]]; then
    echo 'Port in use'; exit 1
  fi
  config=$(nginx -T 2>/dev/null)
  if awk '$1=="server_name" {gsub(/;/,""); for(i=2;i<=NF;i++) print $i}' <<< "$config" | grep -Fx -e "$domain" -e "api.$domain" >/dev/null; then echo "Existing Nginx site for $domain or api.$domain. Review before setup."; exit 1; fi
fi
install -d -m 700 /etc/earth "$dir"
if [[ -f $dir/.env ]]; then
  grep -Fxq "DOMAIN=$domain" "$dir/.env" || { echo 'Existing domain differs'; exit 1; }
else
  printf 'DOMAIN=%s\nAPI_PORT=%s\nWEB_PORT=%s\n' "$domain" "$api" "$web" > "$dir/.env"
fi
if [[ ! -e $dir/api.env ]]; then
  umask 077
  sed -e "s/^BETTER_AUTH_SECRET=$/BETTER_AUTH_SECRET=$(openssl rand -hex 32)/" \
      -e "s/^AUTH_PHONE_IDENTITY_SECRET=$/AUTH_PHONE_IDENTITY_SECRET=$(openssl rand -hex 32)/" \
      api.env.example > "$dir/api.env"
  umask 022
fi
install -m 600 compose.yaml "$dir/"
install -m 755 release.sh /usr/local/sbin/earth-release
install -m 755 backup.sh /usr/local/sbin/earth-backup
echo "1$n 2 * * * root /usr/local/sbin/earth-backup $envname" > "/etc/cron.d/earth-$envname"
if ! id earth-ci >/dev/null 2>&1; then
  useradd -r -M -d /var/lib/earth-ci -s /bin/sh earth-ci
fi
[[ $(getent passwd earth-ci | cut -d: -f6) == /var/lib/earth-ci ]]
install -d -m 755 /var/lib/earth-ci /var/lib/earth-ci/.ssh
keys=/var/lib/earth-ci/.ssh/authorized_keys
for role in frontend backend; do
  cmd="/usr/local/sbin/earth-release $envname $role"
  echo "earth-ci ALL=(root) NOPASSWD: $cmd" > "$dir/$role.sudoers"
  visudo -cf "$dir/$role.sudoers"
  install -m 440 "$dir/$role.sudoers" "/etc/sudoers.d/earth-$envname-$role"
  # Preserve public keys even after the administrator removes the private copies.
  if [[ ! -e $dir/$role.pub ]]; then
    ssh-keygen -q -t ed25519 -N '' -C "earth-$envname-$role" -f "$dir/$role"
  fi
  ssh-keygen -lf "$dir/$role.pub" >/dev/null
  key=$(awk 'NR==1 {print $1, $2}' "$dir/$role.pub")
  echo "restrict,command=\"sudo -n $cmd\" $key" > "$dir/$role.key"
done
cat /etc/earth/*/*.key > "$keys"
chmod 644 "$keys"
install -d -m 755 /var/www/earth-acme
render() {
  sed "s/DOMAIN/$domain/g;s/API_PORT/$api/g;s/WEB_PORT/$web/g" site.template
}
if [[ ! -f /etc/letsencrypt/live/$domain/fullchain.pem ]]; then
  render | sed '/^# TLS/,$d' > "$site"
  [[ -L $link ]] || ln -s "$site" "$link"
  nginx -t && systemctl reload nginx || exit 1
  certbot certonly --webroot -w /var/www/earth-acme -d "$domain" -d "api.$domain" --cert-name "$domain" \
    --non-interactive --agree-tos -m "$email" --deploy-hook 'systemctl reload nginx'
fi
render > "$site"
[[ -L $link ]] || ln -s "$site" "$link"
nginx -t && systemctl reload nginx || exit 1
echo "Set delivery credentials in $dir/api.env before enabling Actions."
awk '{print "31.97.235.248", $1, $2}' /etc/ssh/ssh_host_ed25519_key.pub
