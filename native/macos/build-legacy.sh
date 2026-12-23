#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
# 老 macOS 兼容包：只构建 Intel，最低系统版本由 MACOSX_MIN 指定（默认 Catalina 10.15，High Sierra 线传 10.13）。
xcrun clang -fobjc-arc -mmacosx-version-min=${MACOSX_MIN:-10.15} -arch x86_64 \
  -framework Foundation -framework MediaPlayer -framework AppKit \
  nowplaying.m -o nowplaying
chmod +x nowplaying
file nowplaying
