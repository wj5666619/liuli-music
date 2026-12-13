#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# 注意：只在 macOS runner 上运行。Universal 二进制同时覆盖 Intel 与 Apple Silicon。
xcrun clang -fobjc-arc -mmacosx-version-min=11.0 -arch arm64 -arch x86_64 \
  -framework Foundation -framework MediaPlayer -framework AppKit \
  nowplaying.m -o nowplaying
chmod +x nowplaying
file nowplaying
