#!/usr/bin/env bash
# Refresh only Earth sites that still match the generated configuration.
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 ]] || { echo 'Run with sudo'; exit 1; }
nginx -t
backup=$(mktemp -d /var/backups/earth-nginx.XXXXXXXX)
echo "Nginx backup directory: $backup"
sites=/etc/nginx/sites-available
changed=()
for name in dev stage prod; do
  case $name in
    dev) domain=dev.earth.cosmicowl.in; n=1 ;;
    stage) domain=stage.earth.cosmicowl.in; n=2 ;;
    prod) domain=earth.cosmicowl.in; n=3 ;;
  esac
  site=earth-$name
  if [[ ! -e $sites/$site ]]; then echo "Skipping unconfigured $site"; continue; fi
  [[ -f $sites/$site && ! -L $sites/$site ]]
  sed "s/DOMAIN/$domain/g;s/API_PORT/310$n/g;s/WEB_PORT/320$n/g" site.template > "$backup/$site.new"
  if cmp -s "$sites/$site" "$backup/$site.new"; then continue; fi
  # Preserve local edits by refusing to overwrite a customized site.
  normalized=$(sed "s/310$n/API_PORT/g;s/320$n/WEB_PORT/g;s/$domain/DOMAIN/g" "$sites/$site" | sha256sum)
  if [[ ${normalized%% *} != 5d1b91f73b983c27db96696a2b9ba1ea3ce1a8ced0ed6d0339634143bb51d1c8 &&
        ${normalized%% *} != f5f0d1a9ddb7eba6e3f5d48189ed45f4d89e5fe816a3da74973f67e4a52308bc &&
        ${normalized%% *} != 6da2feac6157721f4eb74066683b716f4cd267563419aa9b886c2a8025271fc5 ]]; then
    echo "Customized site $site. Review diff -u $sites/$site $backup/$site.new before applying." >&2
    exit 1
  fi
  cp -p "$sites/$site" "$backup/$site"
  changed+=("$site")
done
if (( ! ${#changed[@]} )); then echo 'No changes required'; exit 0; fi
rollback() {
  for site in "${changed[@]}"; do cp -p "$backup/$site" "$sites/$site"; done
  nginx -t && systemctl reload nginx
}
trap rollback EXIT
for site in "${changed[@]}"; do install -m 644 "$backup/$site.new" "$sites/$site"; done
nginx -t
systemctl reload nginx
trap - EXIT
echo "Updated ${changed[*]}"
