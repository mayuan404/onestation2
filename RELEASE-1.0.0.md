# onestation2 1.0.0

首个发布版，从 OneStation 分叉出来的独立工作副本（bundle id `app.betternotebook.onestation2`，可与线上版并存）。

## 内存与性能

- 编辑器状态缓存加了 6 份 LRU 上限，关闭标签页立即回收（原来打开过的文档永不释放）
- 星图 iframe 切走后 30 秒自动卸载，回来时重建
- 大文档预览保护：>300KB 不语法染色，>2MB 降级为纯文本
- 空闲软重启：后台挂机 30 分钟且无终端/未保存改动时重载，清掉 WebKit 的堆碎片
- 实测：空载 webview 54–55MB、冷启动 0.43–0.49s、开 60 个文件 188MB、空闲 CPU 0.3–0.7%

## Rust 内核（可开关，默认关闭）

- `core/` 提供 NDJSON-RPC 内核，已接管 `fs.list` / `fs.read` / `fs.stat` 与整套 `pty.*`
- 宿主侧 800ms 超时、异常自动回落到 Swift 实现
- 加密目录、`ssh://` 远端、`.bnenc` 文件**一律不交给内核**，并有自动化用例（`scripts/e2e/core-guard.js`，含变异验证）守住这条边界

## 核心路径实测

- 加密目录：创建 / 锁定拒绝 / 解锁列目录与解密 / 再锁 / 还原明文，全通过
- 远端 SSH（10.117.129.244）：列目录、读、写、`remote.exec` 全通过
- 内核开关两种情况各跑一遍，行为一致

## 体验

- 当前标签：中性提亮 + 左侧 3px 强调竖条 + 标题加粗；后台输出的闪烁不再和“我在哪”抢注意力
- 本地目录变更 0.4–0.8s 内自动刷新（修复了多根工作区只监听最后一个根的问题）
- 预览回收后切回不再空白、星图标签点回来会重新挂载（这两个是内存改造引入的回归，已修并有用例）

## 安装

DMG 拖进「应用程序」即可。安装后在 Spotlight 里搜 `onestation2` 只有一份；
仓库里的开发构建不会注册成第二个同名 app。

## Windows x64

- `onestation2-1.0.0-win-x64.zip`（自包含，无需安装 .NET 8）→ 解压 → 双击 `onestation2.exe`
- 要求 Windows 10 1809+ / Windows 11；WebView2 运行时 Win11 自带，Win10 可能需要装一次（`windows/scripts/install-webview2.ps1`）
- 数据目录从旧的 `%APPDATA%\SuperWorkStation` 平滑迁移到 `%APPDATA%\onestation2`，首次启动自动搬一次
- 本次为**在 macOS 上交叉构建**（`dotnet publish -r win-x64`，工程已开 `EnableWindowsTargeting`），
  与 macOS 版共用同一份 `dist/` 前端产物；功能行为以 CI（windows-latest）为最终依据
