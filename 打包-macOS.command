#!/bin/sh
# 在 macOS 上运行：把当前目录打包成 dist/琉璃音乐.app（双击即可启动）
set -e
cd "$(dirname "$0")"
APP="dist/琉璃音乐.app"
RES="$APP/Contents/Resources"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --exclude .git --exclude dist --exclude node_modules --exclude .tmp \
    --exclude '*.exe' --exclude '*.log' ./ "$RES/"
else
  cp -R ./* "$RES/"
  rm -rf "$RES/dist" "$RES/node_modules" "$RES/.git"
fi

# 生成 .icns
if command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET="$RES/icon.iconset"
  mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$RES/assets/icon-app.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$RES/assets/icon-app.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$RES/AppIcon.icns" >/dev/null
  rm -rf "$ICONSET"
fi

cat > "$APP/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>琉璃音乐</string>
  <key>CFBundleDisplayName</key><string>琉璃音乐</string>
  <key>CFBundleIdentifier</key><string>com.liuli.music</string>
  <key>CFBundleVersion</key><string>0.1.0</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>run</string>
  <key>CFBundleIconFile</string><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>10.13</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF

cat > "$APP/Contents/MacOS/run" <<'EOF'
#!/bin/sh
cd "$(dirname "$0")/../Resources" || exit 1
exec sh 启动.sh
EOF
chmod +x "$APP/Contents/MacOS/run"

echo "已生成：$APP"
echo "双击打开，或拖进「应用程序」文件夹。"
