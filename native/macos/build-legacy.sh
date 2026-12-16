#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# macOS 10.15 Catalina 兼容包：只构建 Intel，最低系统版本跟随 Catalina。
xcrun clang -fobjc-arc -mmacosx-version-min=10.15 -arch x86_64 \
  -framework Foundation -framework MediaPlayer -framework AppKit \
  nowplaying.m -o nowplaying
chmod +x nowplaying
file nowplaying
