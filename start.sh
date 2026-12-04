#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18+ is required. Install it first (e.g. sudo dnf install -y nodejs)."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  npm install --no-audit --no-fund
fi

if command -v firewall-cmd >/dev/null 2>&1; then
  echo "Tip: if phones cannot connect on Fedora, run once:"
  echo "  sudo firewall-cmd --add-port=3443/tcp --add-port=3000/tcp"
fi

exec node server.js
