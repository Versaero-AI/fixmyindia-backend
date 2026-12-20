#!/usr/bin/env bash
set -euo pipefail

# Certbot renew is safe to run frequently: it renews only certificates that
# have entered their renewal window. The deploy hook reloads Nginx only after
# a successful renewal.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"

CERTBOT_BIN="$(command -v certbot || true)"
if [[ -z "$CERTBOT_BIN" ]]; then
  echo "certbot executable not found in PATH" >&2
  exit 1
fi

"$CERTBOT_BIN" renew --quiet --deploy-hook "/usr/bin/systemctl reload nginx"
