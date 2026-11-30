# onestation2 1.0.2

## 修复

**SSH 终端迟迟不连接，导致 tmux 复制失效**：终端启动挂在 `requestAnimationFrame` 上，
窗口不在前台时 WebKit 会把 rAF 节流到几十秒（实测 29s 后才 spawn ssh）。
现在加了 120ms 定时器兜底，打开标签立即连接。

## 验证

app 的 SSH 终端 → tmux attach → 鼠标选择：

```
PTY OSC52 len=2220 → OSC52 copied bytes=24
```

剪贴板内容与被选中的文本一致。修复前 ssh 要 29 秒才起来，期间 tmux 从未 attach。

## 备注

tmux 侧仍需要 `set-clipboard on` + `Ms` 能力（见 `docs/tmux-osc52.md`）；
测试期间遗留的僵尸 tmux 客户端已清理。
