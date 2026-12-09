#!/bin/sh
set -eu
python3 .github/scripts/check-entrypoints.py
export CI=true NEXT_TELEMETRY_DISABLED=1 PUPPETEER_SKIP_DOWNLOAD=true ELECTRON_SKIP_BINARY_DOWNLOAD=1
python3 .github/scripts/test_deploy.py
corepack enable
corepack prepare pnpm@9.0.0 --activate
pnpm install --frozen-lockfile --ignore-scripts
npm test
npm run build:all
