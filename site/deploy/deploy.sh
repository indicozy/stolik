#!/usr/bin/env bash
# Upload site/dist to the owner's server and make it live at https://stolik.indicozy.dev.
# Build first (cd site && npm run build). Needs root SSH to the server:
#   STOLIK_DEPLOY_SSH="ssh -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 -l root 217.117.29.101"
# Each upload goes to /var/www/stolik-site/versions/<id>; `current` switches in one rename; the 3 newest stay.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${STOLIK_DEPLOY_SSH:?set STOLIK_DEPLOY_SSH to the ssh command for root on the server}"
[ -f dist/index.html ] || { echo "no dist/index.html: build the site first" >&2; exit 1; }
if grep -rq 'href="/stolik/' dist; then echo "dist was built with the GitHub Pages base (/stolik): rebuild without SITE_BASE" >&2; exit 1; fi

id="$(date -u +%Y%m%dT%H%M%SZ)-$(git rev-parse --short HEAD)"
tar -C dist -czf - . | $STOLIK_DEPLOY_SSH "set -e
  base=/var/www/stolik-site
  mkdir -p \$base/versions/$id
  tar -C \$base/versions/$id -xzf - --no-same-owner
  chmod -R a+rX \$base/versions/$id
  ln -sfn versions/$id \$base/current.new && mv -T \$base/current.new \$base/current
  ls -1dt \$base/versions/* | tail -n +4 | xargs -r rm -rf
  echo live: $id"
