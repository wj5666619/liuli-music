# 琉音移动端

同一套 Web 界面通过 Capacitor 8 装进 Android 与 iOS 原生外壳，不复制业务代码。`sync-web` 只把运行所需的前端文件拷到 `www/`，原生工程在 `android/` 与 `ios/`。

现成安装包随 [v0.38.8 Release](https://github.com/wj5666619/liuli-music/releases/tag/v0.38.8) 提供：

- Android：`liuli-music-0.38.8-android-debug.apk`，调试签名，可直接安装
- iOS：`liuli-music-0.38.8-ios-unsigned.ipa`，需用 AltStore / Sideloadly / Xcode 自签
- 校验：`SHA256SUMS-mobile.txt`

## 目录

- `scripts/sync-web.mjs`：从仓库根目录收集 `index.html`、压缩后的 JS/CSS、图标、背景、内置插件，输出到 `www/`
- `scripts/make-assets.mjs`：从 `assets/icon.svg` 生成 1024 图标与深色启动图
- `android/`：Android Gradle 工程，包名 `com.wj5666619.liuli`
- `ios/`：Xcode 工程，Bundle ID `com.wj5666619.liuli`，最低 iOS 15
- `.github/workflows/mobile.yml`：在 GitHub Actions 上构建 Android debug APK 与无签名 iOS IPA

## Android

要求 Node 22、JDK 21、Android SDK 36。

```bash
npm ci
npm run sync:web
npx cap sync android
cd android
./gradlew assembleDebug
```

产物：`android/app/build/outputs/apk/debug/app-debug.apk`。debug APK 使用 Gradle 自动生成的调试签名，可以直接安装测试；上架应用商店需要另配 release keystore。

## iOS

要求 macOS、Xcode 16。Capacitor 8 使用 Swift Package Manager，不需要 CocoaPods。

```bash
npm ci
npm run sync:web
npx cap sync ios
open ios/App/App.xcodeproj
```

在 Xcode 里选择开发团队与真机即可签名安装。命令行无签名构建：

```bash
xcodebuild -project ios/App/App.xcodeproj -target App -configuration Release -sdk iphoneos \
  SYMROOT="$PWD/ios/build" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO
```

无签名 `.app` 需要自行打包成 IPA，并用 Sideloadly / AltStore 等工具重签后才能装到 iPhone；App Store 上架仍需 Apple Developer 账号与证书。

## 已做的移动端适配

- 状态栏与手势条使用深色、背景 `#070B13`，Android 通过 SystemBars 注入安全区
- iOS 声明 `UIBackgroundModes: audio`，启动时设置 `AVAudioSession.playback`，支持锁屏与蓝牙继续播放
- Android 注册 `WAKE_LOCK`，WebView 开启硬件加速
- 图标、启动图从现有琉音 SVG 生成，不另做一套品牌
- Web 资源随包内置，断网也能打开壳；在线音源与播放仍取决于网络和插件

## 已知边界

- 文件夹选择器（`webkitdirectory`）在 Android WebView / iOS WKWebView 上不可靠，手机端以多选文件导入为主
- 桌面端的托盘、全局快捷键、独立桌面歌词窗、MP3/FLAC 文件写回、文件夹监听不在移动端
- 无签名 iOS 包不能在 App Store 或未越狱 iPhone 上直接安装
