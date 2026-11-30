# onestation2（独立工作副本）

这个目录是 `SuperStation` 的分叉副本，用于同时推进两件事：

1. **前端内存治理**（WebView 里累积的对象与 DOM）
2. **Rust 内核**（把 fs/pty/remote 这类后端能力抽成一份跨平台实现）

线上正在用的 `OneStation.app` 与本目录完全隔离：这边怎么改、怎么打包、怎么崩，都不影响它。

## 隔离清单

| 项 | 线上原版 OneStation | 本副本 onestation2 |
|---|---|---|
| bundle id | `app.betternotebook.editor` | `app.betternotebook.onestation2` |
| 产物 | `/Applications/onestation2.app` | `build/onestation2.app`（不会自动装到 /Applications） |
| 支持目录 | `~/Library/Application Support/SuperWorkStation` | `~/Library/Application Support/onestation2` |
| 日志 | `~/Library/Logs/SuperWorkStation.log` | `~/Library/Logs/onestation2.log` |
| 缓存 | `~/Library/Caches/SuperWorkStation` | `~/Library/Caches/onestation2` |
| WebKit 数据 | `~/Library/WebKit/app.betternotebook.editor` | `~/Library/WebKit/app.betternotebook.onestation2` |
| 窗口位置记忆 | `SuperWorkStationMainWindow` | `onestation2MainWindow` |

旧的目录接管逻辑（`adopt(...)`）已删除——v2 启动绝不会去搬线上那份 `SuperWorkStation`。

## 构建

```bash
./build.sh              # 产出 build/onestation2.app（含 Rust core，若 cargo 可用）
open build/onestation2.app
```

`./build.sh --install` 会装到 `/Applications/onestation2.app`（与线上 OneStation 并存）。

## Rust core

```
core/            # cargo 包：onestation2-core
core/src/rpc.rs  # NDJSON 协议分发
core/src/main.rs # stdin/stdout 循环
```

协议是「一行一个 JSON」：

```json
{"id":1,"method":"fs.list","params":{"path":"/tmp"}}
{"id":1,"result":[...]}
{"id":1,"error":{"code":"ENOENT","message":"..."}}
```

宿主侧是 `native/CoreBridge.swift`：按需启动子进程、同步等待（800ms 超时）、**任何异常都返回 nil 让调用方回落到 Swift 实现**。

### 开关

```bash
# 开启内核（默认关闭）
ONESTATION_CORE=1 open build/onestation2.app

# 再打开逐次调用日志，确认到底有没有走 Rust
ONESTATION_CORE_LOG=1 ONESTATION_CORE=1 build/onestation2.app/Contents/MacOS/onestation2
```

日志里会看到：

```
CORE 已启动: .../Contents/Resources/core/onestation2-core
CORE 接管 fs.list /Users/songwei/up/work
```

也可以写在 `~/Library/Application Support/onestation2/dev.json`：

```json
{"core":"1","onestation_core_log":"1"}
```

### 当前接管范围

**fs**：`fs.list` / `fs.read` / `fs.stat` / `fs.write`，且必须满足：

- 不是 `ssh://` 远端路径
- 不是加密目录（`FS.vaultRoot` 为空）
- 不是 `.bnenc` 文件

其余一律留给 Swift——加密、远端、Office/PDF 预览这些语义还没在 Rust 侧定清楚，宁可不接管。

**pty**：`pty.open` 由 `ONESTATION_CORE_PTY=1` 决定，之后按 id 前缀（`core-pty-`）路由到内核；
输出走事件 `{"event":"pty.data","id":…,"data":"<base64>"}`，退出走 `{"event":"pty.exit",…}`，
与 Swift 版 `PTY.swift` 的契约一致，前端完全无感。

```bash
ONESTATION_CORE=1 ONESTATION_CORE_PTY=1 ONESTATION_CORE_LOG=1   ./build/onestation2.app/Contents/MacOS/onestation2
```

日志里能看到 `CORE 接管 pty.open` / `CORE 事件 pty.data`。

## 内存改造（本轮）

- `Editor.states`：`retain()` + 6 份 LRU，关标签页立即释放整份 `EditorState`（文档 + 语法树 + 撤销历史）
- 星图 iframe：切走后 30 秒自动卸载（`parkCosmos` / `unmountCosmos`），回来时重建
- 预览：>300KB 不语法染色，>2MB 直接纯文本（避免一次生成几十万 DOM 节点）
- 软重启：后台挂机 30 分钟且没有终端/未保存改动时 `location.reload()`；命令面板里也有「释放内存（重新加载界面）」
- 预览 DOM：切到终端 / 远端 / Git / 星图视图时清空 `previewHost`（切回来重建）

## 实测基线（2026-11-30）

| 实例 | 运行时长 | webview footprint |
|---|---|---|
| onestation2（全新启动、0 标签） | 数秒 | **55 MB** |
| onestation2（开 35 个文件） | 数分钟 | 141 MB |
| onestation2（开 60 个文件） | 数分钟 | 188 MB |
| OneStation（线上原版，2 天） | 2 天 | 580 MB |

结论：**空载基线很轻，580 MB 基本全是两天里累积的状态**——也就是本轮这几处改造要打的靶子。
