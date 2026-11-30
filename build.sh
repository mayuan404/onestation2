#!/bin/bash
set -e
cd "$(dirname "$0")"
APP="build/onestation2.app"
echo "==> building web assets"
if [ "$1" == "--dev" ]; then
  echo "   (skipping vite build, dev mode expects BNB_DEV_URL)"
else
  # 关键：vite 失败必须立刻中止。以前失败时 make_dmg 会静默打包旧 build 目录，
  # 结果发布出去的版本和源码不一致（0.9.13 就踩过）。
  if ! npx vite build --logLevel warn; then
    echo "!! vite build 失败，中止（不覆盖旧产物）" >&2
    exit 1
  fi
  if [ ! -f dist/index.html ]; then
    echo "!! dist/index.html 不存在，vite 产物异常" >&2
    exit 1
  fi
fi
# 打包出来的开发副本不要进 Spotlight 索引：否则它会和 /Applications 里的正式安装版
# 同名同 bundle id，搜出来是两份，LaunchServices 还可能优先解析到仓库里这份。
mkdir -p build && touch build/.metadata_never_index
echo "==> assembling bundle"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"
cp native/Info.plist "$APP/Contents/Info.plist"
[ -f native/AppIcon.icns ] && cp native/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
if [ -d dist ]; then cp -R dist/. "$APP/Contents/Resources/web/"; fi
[ -d samples ] && cp -R samples "$APP/Contents/Resources/samples"
if [ -d native/cosmos ]; then
  echo "   (bundling cosmos)"
  mkdir -p "$APP/Contents/Resources/cosmos"
  cp -R native/cosmos/. "$APP/Contents/Resources/cosmos/"
fi
echo "==> compiling swift"
swiftc -O -swift-version 5 -target arm64-apple-macos13.0 \
  -framework AppKit -framework WebKit -framework CryptoKit \
  -o "$APP/Contents/MacOS/onestation2" native/*.swift
echo "==> building rust core"
if [ -f core/Cargo.toml ]; then
  CARGO="${CARGO:-$HOME/.cargo/bin/cargo}"
  [ -x "$CARGO" ] || CARGO="cargo"
  if ( cd core && "$CARGO" build --release ); then
    mkdir -p "$APP/Contents/Resources/core"
    cp core/target/release/onestation2-core "$APP/Contents/Resources/core/onestation2-core"
    echo "   (bundled core/onestation2-core)"
  else
    echo "!! rust core 构建失败，本次先不带内核（app 仍可用，自动回落 Swift 实现）" >&2
  fi
else
  echo "   (skip: no core/Cargo.toml)"
fi
echo "==> codesign (ad-hoc)"
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
echo "==> done: $APP"

# 可选：构建完直接装到 /Applications（用户验证时不用手动拷）
if [ "$1" == "--install" ] || [ -n "$INSTALL_TO_APPLICATIONS" ]; then
  echo "==> 安装到 /Applications"
  /usr/bin/ditto "$APP" "/Applications/onestation2.app"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister \
    -f /Applications/onestation2.app >/dev/null 2>&1 || true
  echo "==> 已安装：/Applications/onestation2.app"
fi
