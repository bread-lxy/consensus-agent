#!/usr/bin/env bash
set -euo pipefail

# Run this once on a fresh Oracle Linux/Ubuntu Always Free VM. It does not
# create cloud accounts or write secrets; put a .env beside the checkout first.
APP_DIR="${APP_DIR:-/opt/consensus-agent}"
REPO_URL="${REPO_URL:-https://github.com/bread-lxy/consensus-agent.git}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root or through sudo." >&2
  exit 1
fi

if command -v apt-get >/dev/null 2>&1; then
  apt-get update
  apt-get install -y ca-certificates curl git docker.io
  if ! docker compose version >/dev/null 2>&1; then
    if apt-cache show docker-compose-v2 >/dev/null 2>&1; then
      apt-get install -y docker-compose-v2
    else
      apt-get install -y docker-compose-plugin
    fi
  fi
  systemctl enable --now docker
else
  echo "This bootstrap script currently supports Debian/Ubuntu images." >&2
  exit 1
fi

if [[ ! -d "$APP_DIR/.git" ]]; then
  mkdir -p "$(dirname "$APP_DIR")"
  git clone "$REPO_URL" "$APP_DIR"
else
  git -C "$APP_DIR" fetch origin main
  git -C "$APP_DIR" checkout main
  git -C "$APP_DIR" reset --hard origin/main
fi

if [[ ! -f "$APP_DIR/.env" ]]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  echo "Created $APP_DIR/.env. Fill secrets and DATABASE_URL, then run this script again." >&2
  exit 2
fi

cd "$APP_DIR"
docker compose --env-file .env -f docker-compose.prod.yml up -d --build
docker compose --env-file .env -f docker-compose.prod.yml ps
