#!/usr/bin/env bash
# Run in a built backend/ after npm prune --omit=dev, before packaging: keep only the linux/x64 onnxruntime and smoke-test native modules.
set -euo pipefail
cd "$(dirname "$0")/.."
# onnxruntime-node ships every platform's runtime (~290 MB); keep only linux/x64.
find node_modules/onnxruntime-node/bin -mindepth 2 -maxdepth 3 -type d \( -name darwin -o -name win32 -o -path '*/linux/arm64' \) -prune -exec rm -rf {} +
node --input-type=module -e 'import { detect } from "./dist/generation/face/yunet.js"; if (!Array.isArray(await detect(new Uint8Array(32 * 32 * 3), 32, 32))) process.exit(1)'
node --input-type=module -e 'import sharp from "sharp"; await sharp({create:{width:1,height:1,channels:4,background:"white"}}).png().toBuffer()'
