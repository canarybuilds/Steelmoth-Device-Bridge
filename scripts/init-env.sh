#!/usr/bin/env bash
set -euo pipefail

PORT="${OVERRIDE_BRIDGE_PORT:-8095}"
SECRET="${OVERRIDE_BRIDGE_SHARED_SECRET:-}"

if [ -f .env ]; then
  if [ -n "$PORT" ]; then
    grep -q '^DEVICE_BRIDGE_PORT=' .env \
      && sed -i "s/^DEVICE_BRIDGE_PORT=.*/DEVICE_BRIDGE_PORT=${PORT}/" .env \
      || echo "DEVICE_BRIDGE_PORT=${PORT}" >> .env
  fi
  # Migrate legacy static IP serial (172.31.240.10:5555) to Docker Compose DNS (android-emulator:5555)
  if grep -q '^ANDROID_SERIAL=172\.31\.240\.10:5555$' .env 2>/dev/null; then
    sed -i 's/^ANDROID_SERIAL=172\.31\.240\.10:5555$/ANDROID_SERIAL=android-emulator:5555/' .env
  fi
  chmod 600 .env
  exit 0
fi

if [ -z "$SECRET" ]; then
  SECRET="$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi

umask 077
cat > .env <<EOF
DEVICE_BRIDGE_PORT=${PORT}
DEVICE_BRIDGE_HOST_BIND=127.0.0.1
DEVICE_BRIDGE_PUBLIC_URL=
DEVICE_BRIDGE_SHARED_SECRET=${SECRET}
DEVICE_BRIDGE_TOKENS=
DEVICE_PACKAGE_ALLOWLIST=
ANDROID_EMULATOR_IMAGE=budtmo/docker-android:emulator_14.0
EMULATOR_DEVICE=Samsung Galaxy S10
EMULATOR_DATA_MB=4096
EOF
chmod 600 .env
