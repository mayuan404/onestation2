<p align="center">
  <img src="docs/screenshot-light.png" alt="onestation2" width="720">
</p>

<h1 align="center">onestation2</h1>

<p align="center">
  <b>文件 / 笔记 / 终端 / 远程仓库，一个窗口全搞定</b><br>
  <i>Documents, notes, terminals and remote repos — all in one window.</i>
</p>

<p align="center">
  <a href="https://www.deepseek.com/"><img alt="Powered by DeepSeek" src="https://img.shields.io/badge/Powered%20by-DeepSeek-4D6BFE"></a>
  <img alt="macOS 13+" src="https://img.shields.io/badge/macOS-13%2B-black">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0078D4">
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-green">
</p>

<p align="center">
  <b>中文</b> · <a href="README.en.md">English</a>
</p>

> **Powered by DeepSeek** —— AI 助手默认由 `deepseek-flash` 驱动，可换成任何 OpenAI 兼容接口；这个项目本身也是和 **DeepSeek Harness** 结对开发的。

原生 Swift 外壳 + 系统 WebView，约 **3 MB**，启动即开。左侧导航栏分成「本地」「远程」两个 tab，各自管自己的树；右边是编辑器、预览和终端。

---

## 能做什么

| 能力 | 说明 |
| --- | --- |
| **文档** | Markdown（GFM、代码高亮、相对图片）、代码（CodeMirror 6，20+ 语言）、图片、CSV/TSV、HTML、PDF、EPUB、Office（系统 Quick Look）、音视频 |
| **编辑** | 编辑 / 对比 / 预览三态；**左右分屏**同时看两个文件（⌘\\，右栏有自己的标签栏）；按文件保留撤销历史；自动保存；JSON / sh / py / js 语法检查 |
| **代码跳转** | **⌘ + 点击** 符号跳到定义；右键可 **跳转到定义 / 查找引用**（本地与远端仓库都支持，启发式） |
| **文件管理** | 单栏 / 双栏、拖动排序与移动、批量重命名、目录大小、Quick Look、压缩包解压 |
| **本地 Git** | 打开的是 git 仓库时，根节点显示 `⎇ 分支 ↑n`、文件显示 M/A/D/?? 标记，右键 Git 面板 / fetch / pull / push / 提交 |
| **终端** | 本地 zsh 与 SSH 多标签；会话可保存（分组、颜色、初始目录、密码）；终端内 ⌘F 搜索；回滚 8000 行 |
| **快速命令** | 全局命令库（只存名称 + 内容），SSH 会话登录后一键发送到当前 shell |
| **远程工作区** | 在「远程」tab 挂 SSH 上的仓库目录，像本地一样展开、编辑、保存；分支与改动标记；git 操作；拖动移动/复制文件 |
| **搜索** | ⌘⇧F 同时搜文件名与内容（本地 + 远端，带 `1/12` 命中计数）；**右键目录「在此目录搜索」**；⌘P 快速打开；⌘K 命令面板 |
| **AI 助手** | 侧边面板，自动附带当前文档（PDF/EPUB 会先抽取文本），可整体改写、插入、替换选中 |
| **加密** | 目录或单文件 AES-256-GCM（PBKDF2-SHA256，21 万次）；空闲 15 分钟自动锁定 |
| **文本选择** | 双击按分隔符选词（默认空格、冒号、常见标点，可在设置里改）；三击选整行；`⌘↑` / `⌘↓` 按整行跳 |
| **界面** | 101 套深浅配色、4 套文件图标配色；**三档界面字号 + 跟随内容缩放**；自定义右键菜单可复制 `路径:行号` |

## 安全设计

- Markdown **不执行内联 HTML**，页面有严格 CSP
- 自定义协议只放行**已授权目录**，笔记内容读不到 `~/.ssh` 之类的位置
- 写操作同样受白名单限制：只有你打开过或通过对话框选过的目录才可写
- SSH 密码存 `~/Library/Application Support/onestation2/ssh-secrets.json`（0600），不进设置、不进日志
- AI 的 API Key 存同目录 `ai.key`（0600）

## 下载与安装

| 平台 | 文件 | SHA-256 |
| --- | --- | --- |
| macOS 13+ | `onestation2-2.0.2.dmg` | `见 release 附件` |
| Windows x64 | `onestation2-2.0.2-win-x64.zip`（自包含） | `见 release 附件` |

**macOS**：打开 DMG 拖进「应用程序」。ad-hoc 签名，首次打开请**右键 → 打开**；仍被拦时执行：

```bash
xattr -dr com.apple.quarantine /Applications/onestation2.app
```

**Windows**：解压整个文件夹，双击 `onestation2.exe`（无需安装 .NET）。缺 WebView2 时运行 `scripts\install-webview2.ps1`；未签名，SmartScreen 选「更多信息 → 仍要运行」。

**从旧版本升级**：首次启动会自动迁移旧 bundle id（`app.betternotebook.onestation2` 时代）的 WebKit 数据与 localStorage，
工作区、会话与主题都会保留；详见 [docs/onestation2.md](docs/onestation2.md)。

## 从源码构建

```bash
npm install
./build.sh                  # → build/onestation2.app
./make_dmg.sh               # → release/onestation2-<version>.dmg
./scripts/e2e/run.sh scripts/e2e/smoke.js 2>&1 | grep SUMMARY
```

## 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `⌘O` / `⌘P` / `⌘K` | 添加文件夹 / 快速打开 / 命令面板 |
| `⌘⇧F` | 全局搜索（文件名 + 内容） |
| `⌘F` | 文档内搜索；终端内搜索 |
| `⌘\` | 左右分屏开关 |
| `⌘⇧B` / `⌘⇧T` | 文件管理 / 新建本地终端 |
| `⌘⇧A` | AI 助手 |
| `⌥⌘N` | 全局呼出 / 隐藏窗口 |
| `⌘ + 点击` | 跳到定义 |
| 双击 / 三击 | 选词 / 选整行 |

## 更新记录

- 每个版本见 [CHANGELOG.md](CHANGELOG.md)
- 2.0.0：移除星图（Cosmos）、项目标识统一为 onestation2
- 1.0.x：分屏、代码跳转、搜索改进、PDF 与滚动位置修复等

## License

MIT
