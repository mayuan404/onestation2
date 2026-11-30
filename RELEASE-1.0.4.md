# onestation2 1.0.4

## 加固

**全屏切换后的终端尺寸**：`1.0.3` 加了 ResizeObserver，但 macOS 进出全屏时视口尺寸会变两次
（动画中 + 动画结束），偶尔会停在中间尺寸，进而让 tmux 状态行错位。

现在：

- `ui.fullscreen` 事件触发后立即重排 + 350ms 补一次
- `window.resize` 兜底（换显示器 / 系统缩放）

配合 1.0.3 的 ResizeObserver，拖侧栏、缩放窗口、进出全屏都应保持 pty 尺寸与视口一致。
