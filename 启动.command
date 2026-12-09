#!/bin/sh
# 琉璃音乐 · macOS 启动器（双击这个 .command 文件）
# 第一次使用如果提示没有权限，在终端执行：chmod +x 启动.command
cd "$(dirname "$0")" || exit 1

if command -v node >/dev/null 2>&1; then
  exec node serve.mjs
fi

if command -v python3 >/dev/null 2>&1; then
  python3 -m http.server 5173 --bind 127.0.0.1 >/dev/null 2>&1 &
  SRV=$!
  sleep 1
  open "http://127.0.0.1:5173/index.html"
  echo "服务已启动：http://127.0.0.1:5173/index.html"
  echo "关闭这个终端窗口即停止服务。"
  wait $SRV
  exit 0
fi

if [ -x "/Applications/琉璃音乐.app" ]; then
  open "/Applications/琉璃音乐.app"
  exit 0
fi

echo "需要 Node.js 或 Python 3，或者先运行一次 打包-macOS.command 生成 .app。"
read -r _
