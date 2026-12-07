# onestation2（独立工作副本）

> 项目说明（中英双版）：[README.md](../README.md) · [README.en.md](../README.en.md)

这个目录是 `SuperStation` 的分叉副本，用于同时推进两件事：

1. **前端内存治理**（WebView 里累积的对象与 DOM）
2. **Rust 内核**（把 fs/pty/remote 这类后端能力抽成一份跨平台实现）

线上正在用的 `OneStation.app` 与本目录完全隔离：这边怎么改、怎么打包、怎么崩，都不影响它。

## 隔离清单

本副本已经把自己的标识统一成 onestation2（不再沿用历史名 `betternotebook`）：

| 项 | 线上原版 OneStation | 本副本 onestation2 |
|---|---|---|
| bundle id | 由 OneStation 自己维护 | `app.onestation2` |
| 产物 | `/Applications/onestation2.app` | `build/onestation2.app`（不会自动装到 /Applications） |
| 支持目录 | `~/Library/Application Support/SuperWorkStation` | `~/Library/Application Support/onestation2` |
| 日志 | `~/Library/Logs/SuperWorkStation.log` | `~/Library/Logs/onestation2.log` |
| 缓存 | `~/Library/Caches/SuperWorkStation` | `~/Library/Caches/onestation2` |
| WebKit 数据 | 由 OneStation 自己维护 | `~/Library/WebKit/app.onestation2` |
| 窗口位置记忆 | `SuperWorkStationMainWindow` | `onestation2MainWindow` |

启动时只读写自己的目录，绝不会去搬线上那份 `SuperWorkStation`。

### 从旧标识升级

旧版本的 bundle id 是 `app.betternotebook.onestation2`、自定义 scheme 是 `betternotebook://`。
首次启动新版本时会自动做一次性迁移（见 `migrateLegacyIdentity()` / `LegacyOriginImporter`）：

- 把 `~/Library/WebKit/app.betternotebook.onestation2` 等目录搬到新 id 下
- 用隐藏 WebView 打开旧 scheme 的导出页，把旧 origin 的 localStorage（工作区、会话、主题等）写到新 origin
- 更老的 `app.betternotebook.editor*` 缓存目录移进废纸篓
- 迁移完成后写 `~/Library/Application Support/onestation2/.legacy-origin-migrated` 标记，不再重复执行

注意：加密文件内部的校验串 `betternotebook-vault-v1` **保持不改**，否则历史加密文件会解不开。

## 构建

```bash
./build.sh              # 产出 build/onestation2.app（含 Rust core，若 cargo 可用）
open build/onestation2.app
```

`./build.sh --install` 会装到 `/Applications/onestation2.app`（与线上 OneStation 并存），并注册到 LaunchServices。

### 安装与「Spotlight 搜不到/不是第一个」

开发构建（`build/onestation2.app`）和正式安装版同名同 bundle id，若两者都被 Spotlight 收录，
搜索会出现两份，`open -a` 也可能解析到仓库里那份。现在：

- `build.sh` 会在 `build/` 放 `.metadata_never_index`（实测对已存在的索引不生效，
  所以**发布/安装完要顺手把 `build/onestation2.app` 移走**，否则搜索里仍会出现两份；
  e2e 的 `run.sh` 发现产物缺失会自动重建）
- `scripts/e2e/run.sh` 直接执行 bundle 内的可执行文件，不再用 `open`（不触发 LaunchServices 注册）
- 正式版安装后执行一次：
  ```bash
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f /Applications/onestation2.app
  mdimport /Applications/onestation2.app
  ```
  之后 `mdfind "kMDItemCFBundleIdentifier == 'app.onestation2'"` 只应返回 `/Applications` 这一份。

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

## 回归检查记录（vs 线上 OneStation）

对比方式：逐文件 diff（`src/`、`native/`、`build.sh`）+ `scripts/e2e/*` 全套 + 针对改动路径的自写用例。

### 修掉的两个真回归

1. **预览回收后切回来空白**
   `releasePreviewDom()` 清空了 `previewHost`，但没有让 `updatePreview()` 的缓存失效，
   切回文档时命中 `previewDocId === doc.id && previewText === doc.text` 的短路，预览不再重建。
   修复：清 DOM 的同时把 `previewDocId` / `previewText` 置空。

2. **星图 iframe 卸载后点标签回不来**
   `parkCosmos()` 30 秒拆掉 iframe 后，点回「星图」标签只走 `syncActive()` 的分支，
   那里只切 class 不挂载，导致空白。
   修复：抽出 `ensureCosmosMounted()`，标签激活时若 `cosmosFrame` 为空就重新挂载。

### e2e 结果

| 用例 | 结果 |
|---|---|
| smoke | 4/4 |
| tabs | 13/13（预置 workspace 后） |
| select | 5/5 |
| ui | 4/4（预置 workspace 后） |
| settings | 4/4 |
| pty | 2/2 |
| quickcmd | 16/19 |
| sessions | 3/4 |

`quickcmd` / `sessions` 的 4 个失败项都是 `.modal h3` 选择器命中了堆叠的「发现未保存的草稿」弹窗，
且 `sessions.ts` / `quickcmd.ts` 与线上版本逐字节相同 —— 属于测试选择器脆弱，不是功能回归。

### 预防性加固

- `fs.write` 不再交给 Rust 内核：Swift 侧有 `AllowedRoots.guardWrite` 写入白名单，绕过它会放宽权限
- Rust `fs.list` 补上 `.bnenc` 显示名与 `encrypted` 标记，与 Swift 版一致
- `skipHighlight` 用 `try/finally`，渲染异常也不会卡在「不染色」状态
- 补 `.md-raw` 样式（超大文档降级为纯文本时不再是无样式 `<pre>`）

## 性能实测（2026-11-30）

| 指标 | 数值 |
|---|---|
| 冷启动到首屏可交互（BOOT ok） | 0.43–0.49 s（内核开/关无差异） |
| 空载 webview footprint | 54–55 MB |
| 开 35 个文件 | 141 MB |
| 开 60 个文件 | 188 MB |
| 空闲 CPU | 0.3–0.7 % |
| 安装包 / web 资源 / 内核 | 3.9 MB / 1.9 MB（与线上持平）/ 477 KB |
| `fs.list` ×200 走 JS 桥 | 93 ms（Swift）/ 83 ms（Rust） |
| `fs.stat` ×100 | 15 ms（Swift）/ 23 ms（Rust） |

结论：**Rust 内核在 fs 上没有可测提速**——瓶颈是 JS↔native 的往返（~0.4 ms/次），不是系统调用。
它的价值在跨平台复用与后续 pty/remote 的一致性。

### 剩余热点（按投入产出）

1. **每标签 ~2 MB**：60 档 188 MB。已有 EditorState LRU，但仍可加「超过 N 个标签自动休眠」。
2. **highlight.js 19 种语言全量进包**：1.8 MB JS 里占比最高，改按需 `import()` 能同时降包体与解析内存。
3. **文件树无虚拟化**：大目录一次性建 DOM。
4. **内核 IPC 是同步阻塞**（800 ms 超时）：批量 fs 调用会占主线程，建议改异步队列 + 合并请求。
5. **软重启自愈**：能清 bmalloc 碎片，但会断终端；建议有终端时提示、无终端自动。

## 加密目录 / 远端 SSH 实测（2026-11-30，core 开关各跑一遍）

测试目标：`10.117.129.244`（root，本机 ssh 密钥可直连）；加密目录建在工作区 `~/up/work/vault-test`。

### 发现并修复的一个安全级路由漏洞

内核路由守卫原来只判断 `FS.vaultRoot(for: target) == nil`，但 `vaultRoot` 是从**父目录**往上找标记的，
所以「加密目录本身」不命中 —— 于是 `fs.list` 被 Rust 接管，**锁定的加密目录照样能列目录**（文件名泄露，
且绕过了 Swift 侧的「目录已锁定」判断）。

修复：守卫增加 `!FS.isVaultRoot(target)`，加密目录本身与内部路径全部回落 Swift。
验证：修复后日志里 `CORE 接管 ...vault-test` 只在 `vault.remove` 之后出现（那时已是普通目录）。

### 另外对齐的一处行为差异

Rust `fs.list` 起初把加密目录标成 `inVault: true`，而线上版本是 `vault: true, inVault: false, vaultRoot: ""`。
已按线上语义改回，父目录列表两边完全一致。

### 结果（core on / off 各 12 项，全 PASS）

| 检查 | core on | core off |
|---|---|---|
| 锁定状态下 list 被拒（"目录已锁定"） | PASS | PASS |
| 解锁后 list 显示明文文件名 | PASS | PASS |
| 列表里 encrypted 标记 + `.bnenc` 路径 | PASS | PASS |
| 读加密文件能解密 | PASS | PASS |
| 重新加锁后再次拒绝 | PASS | PASS |
| `vault.remove` 还原明文 | PASS | PASS |
| 父目录列表标记 vault 目录 | PASS | PASS |
| 远端 `fs.list`（37 项，~130ms） | PASS | PASS |
| 远端 `fs.read`（/etc/hostname → sw_dev） | PASS | PASS |
| 远端 `fs.write` + 回读 | PASS | PASS |
| `remote.exec`（EXIT 0，stdout 正确） | PASS | PASS |
| 全程无 vault 路径进入内核 | PASS | PASS |

测试用的加密目录已还原为明文并移入废纸篓，工作区未留下带测试密码的目录。

## 内核路由守卫的自动化用例

`scripts/e2e/core-guard.js`（跑在 `all.sh` 里）把「哪些调用能交给 Rust 内核」这条边界固定成不变式：

- 判定逻辑抽成 `coreEligible(method, params)`，与真正转发时共用同一段代码
- 新增 `core.eligible` 调试接口，**不依赖内核进程是否在跑**，所以能脱离运行态断言

断言内容（对 `coreMethods` 里的每个方法都跑一遍，共 16 项）：

| 输入 | 期望 |
|---|---|
| `/tmp`（普通目录） | eligible = true |
| 加密目录本身 | false，reason=`vault-root` |
| 加密目录内部普通路径 | false，reason=`inside-vault` |
| `.bnenc` 文件 | false，reason=`encrypted-file` |
| `ssh://…` 远端路径 | false，reason=`remote-path` |
| 锁定状态下真的 `fs.list` | 抛「目录已锁定」 |
| 解锁后读加密文件 | 明文正确 |

**变异验证**：把 `!FS.isVaultRoot(target)` 这行删掉、重新构建后跑用例，立刻 3 项变红
（`fs.list/read/stat blocked on vault root :: ok`），恢复后 16 项全绿 —— 说明这条用例确实能抓住当初那个漏洞。
`coreMethods` 以后加方法而忘加守卫，也会在这里立刻红。

## 本地目录变更刷新（UX 修复）

**症状**：本地目录里增删文件后，侧边树很久才更新（实测原来多根场景可达“看似 10s 才变”）；远程目录反而更快。

**根因**：

1. `Bridge.watch(root:)` 只保留**一个** `FileWatcher`，新 watch 会把旧的中断。
   工作区有多个根时，只有最后打开的那个在被监听；先打开的那些目录**永远收不到 FSEvents**，
   只能等别的操作顺带触发刷新 —— 这就是“慢”的来源。
2. 本地树没有“窗口回焦补一次”的兜底（远端有 `refreshRemoteTree`）。

**修复**：

- 宿主改为 `[root: FileWatcher]` 字典，每个根目录一条流；新增 `fs.unwatch` / `fs.watchStatus`
- 前端移除根目录时 `fs.unwatch`；窗口回焦 / 可见性变化时对本地树做 2s 节流的兜底刷新
- FSEvents latency 0.25 → 0.15s、宿主批量 0.12 → 0.08s、前端 debounce 320 → 200ms

**实测（端到端，从落盘到树里多出一行）**：

| 场景 | 修复前 | 修复后 |
|---|---|---|
| 应用内新增 / 删除（单根） | ~0.4s | **370ms** |
| 外部 touch（Finder/终端） | 多根时可能一直不更新 | **386–826ms** |
| 多根同时监听 | 只有最后一个根有流 | `watchStatus` 返回全部根，两边都能更新 |

**关于底部的刷新按钮**：仍然有用（强制 `invalidate + refresh`，⌘R 同效），但现在是兜底而不是唯一手段 ——
正常情况下 0.4–0.8s 内自动更新。如果哪天又变慢，先看 `fs.watchStatus` 是否包含该目录：
不含说明 watch 没建立，含但还是慢才是事件/渲染的问题。

## 标签页「当前位置」辨识度（UX 修复）

**症状**：当前标签页高亮不够明显，尤其别的标签出现 SSH 输出闪烁时，容易分不清自己在哪个标签。

**问题**：原来 active 只是「略带提亮 + 0.5px 描边」，而后台输出的静态态是「20% accent 底色」——
输出态的视觉重量反而比当前标签更重，两个状态看起来很像。

**改法**：把两种状态拆成不同的视觉语言，而不是靠亮度差

| 状态 | 表达 |
|---|---|
| 当前标签 | 中性提亮（`--panel-2`，一层干净的炭灰/浅灰）+ 左侧 3px 常亮强调竖条 + 标题加粗 |
| 后台有输出 | **不铺底色**，只靠闪烁动画（保留原来的 3 次 flash）+ 呼吸圆点 + accent 加粗标题 |

**迭代记录**：第一版给当前标签叠了 accent 渐变底 + 55% 描边，在深色主题里糊成一片灰蒙蒙的雾（用户反馈），
已改为中性提亮 + 竖条：既有“抬起”的层次，又没有任何颜色雾。深浅主题都截图验证过。

这样静止状态下的「底色」专属于当前标签，闪烁仍然是全界面最抢眼的信号 —— 两者不再互相混淆。
标题滚动可见性原本就有（切标签自动滚进视野），无需改动。

深色 / 浅色主题都验证过截图（`dev.snapshot` 抓 WebView）。
