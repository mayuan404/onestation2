# onestation2 1.0.5

## 真正的根因

前面几版只修了「前端把尺寸送进本地 pty」，但远端一直没跟上。实证（远端记录 tty 尺寸）：

```
窗口变宽到 230 列后：  stty size → 50 170   （没变）
```

`PTYSession` 在 DispatchQueue 线程里 `forkpty`，libdispatch 工作线程屏蔽了 SIGWINCH，
**子进程继承了这个屏蔽字**：ssh 收不到 SIGWINCH 就不会发 `window-change`，
远端 pty / tmux 永远停在打开时的尺寸。

修复：子进程 exec 前清空信号屏蔽字（并复位 SIGWINCH/SIGPIPE）。

## 验证

- 远端：`50 170` → `50 230`
- tmux：窗口 1800→2400 宽，`tmux list-clients` 从 `170x50` → `241x50`
- 单标签、双标签、全屏切换均一致

## 附带

- 保留 `ui.setContentSize` / `ui.toggleFullscreen` 两个调试 API（排障时用来稳定复现尺寸问题）
- 前端仍保留 ResizeObserver + 全屏双次重排 + `window.resize` 兜底
