# onestation2 1.0.3

## 修复

**终端尺寸变化后 tmux 状态行刷屏**：应用原来没有监听窗口/容器尺寸变化，
拖侧栏、缩放窗口、切标签后 pty 尺寸不更新。tmux 仍按旧宽度画状态行，
与视口错位后每次重绘都会换行+滚动，表现为整屏 `[chat] 0:[tmux]*`。

现在终端会观察自身容器（ResizeObserver，80ms 防抖），尺寸变化立即 fit 并同步给 pty；
重复的 resize 会被去重。

## 验证

侧栏 380px → 120px：

- 终端列数 166 → 197
- 服务端 `tmux list-clients` 尺寸同步变化（156x45 → 170x50）
- 不再出现状态行堆积

已被刷乱的画面按 `Ctrl-L` 或 `tmux refresh-client -S` 重绘即可。
