#!/usr/bin/env bash
# Run inside an isolated Linux amd64 build environment, in extracted backend/.
set -euo pipefail
test "$(uname -s)" = Linux
test "$(uname -m)" = x86_64
node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
# CPU only: skip onnxruntime-node's CUDA download on linux/x64.
ONNXRUNTIME_NODE_INSTALL=skip npm ci
npm run build
npm prune --omit=dev
bash deploy/prune-runtime.sh
tar --hard-dereference -czf "../riflo-$(cat RELEASE)-linux-amd64.tar.gz" dist node_modules package.json package-lock.json RELEASE deploy
