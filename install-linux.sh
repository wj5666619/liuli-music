#!/bin/sh
# 把琉璃音乐装进 Linux 应用菜单（当前用户，不需要 root）
# 用法：bash install-linux.sh
set -e
DIR=$(cd "$(dirname "$0")" && pwd)
APPS="$HOME/.local/share/applications"
mkdir -p "$APPS"

cat > "$APPS/liuli-music.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=琉璃音乐
Name[en]=Liquid Music
Comment=本地优先的全平台音乐播放器
Exec=bash -c 'cd "$DIR" && exec sh 启动.sh'
Path=$DIR
Icon=$DIR/assets/icon-app.png
Terminal=true
Categories=AudioVideo;Audio;Player;
StartupNotify=false
EOF

chmod +x "$APPS/liuli-music.desktop"
echo "已写入：$APPS/liuli-music.desktop"
echo "在应用菜单里搜索「琉璃音乐」即可启动。"
