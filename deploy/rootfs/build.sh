#!/bin/bash
set -euo pipefail
printf '%s\n' "${ROOTFS_REVISION:0:12}" > rootfs-revision.txt
npm ci
npm run build
node dist/index.js --version
