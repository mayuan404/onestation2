# tmux「选中即复制到系统剪贴板」配置

onestation2 的终端（xterm.js）实现了 OSC 52，所以 tmux 里选中文本可以直接进 macOS 剪贴板。
但它需要 tmux 侧**两个条件同时满足**，缺一个就会「选中有 buffer、剪贴板没反应」。

## tmux 需要的配置

```tmux
set -g mouse on
set -g set-clipboard on
set -as terminal-features 'xterm*:clipboard'
# 关键：显式声明终端支持设置剪贴板。
# tmux 3.6 上只写 terminal-features 时，内部不一定会给终端补上 Ms 能力，
# 结果就是 copy 完只更新 buffer，不向终端发 OSC 52，表现为「选中复制失效」。
set -as terminal-overrides ',xterm*:Ms=\E]52;%p1%s;%p2%s\007'
```

改完执行 `tmux source-file ~/.tmux.conf`，并且**重新 attach 一次**，让 client 用上新能力。

## 怎么确认

1. 在 tmux 里选中一段文字，看 macOS 剪贴板有没有更新；
2. 或者看 onestation2 日志（`~/Library/Logs/onestation2.log`）：

```
PTY OSC52 len=5608 head=.]52;;...     ← 序列到了 App
OSC52 copied bytes=12                  ← 解析并写入剪贴板成功
```

只有第一行没有第二行 → App 解析/写剪贴板的问题；
两行都没有 → tmux 没发，回到上面的配置检查。

## 直接验证 App 这一侧

在终端里手发一条 OSC 52（不经过 tmux 的选中逻辑）：

```bash
printf '\033]52;c;%s\a' "$(printf hi | base64)"
```

弹出「已复制到系统剪贴板」且日志出现 `OSC52 copied` → App 侧正常。

## 端到端验证（不经鼠标，可直接复现）

tmux 的复制状态是服务端的，所以可以从**另一个 ssh 连接**驱动它，
这样就能把「tmux 发没发 OSC 52」和「App 收没收、写没写剪贴板」分开：

```bash
# 1) 在 App 的终端里 attach 一个专用会话
ssh -tt root@<host> 'tmux new-session -A -s os2t'

# 2) 另开一个 shell，让 tmux 在这个会话里做一次 copy
ssh root@<host> "tmux send-keys -t os2t 'printf \"LINE_ONE_ABC\\n\"' Enter; sleep 1; \
  tmux copy-mode -t os2t; tmux send-keys -t os2t -X select-line; \
  tmux send-keys -t os2t -X copy-selection-and-cancel"

# 3) 看剪贴板/日志
pbpaste | head -c 40
grep OSC52 ~/Library/Logs/onestation2.log | tail -2
```

2026-11-30 在 1.0.0 上实测通过：`PTY OSC52 len=1013` → `OSC52 copied bytes=13` → 剪贴板拿到被选中的行。

## 排查顺序（复制不生效时）

1. `tmux show-options -g set-clipboard` → 必须是 `on`
2. `tmux show-options -gv terminal-overrides | tr ',' '\n' | grep Ms` → 要有 `xterm*:Ms=...`
3. `tmux list-clients -F '#{client_termname} #{client_termfeatures}'` →
   当前这个客户端必须带 `clipboard`（说明 tmux 认为它能接收 OSC 52）
4. 改完配置要 **重新 attach**：tmux 在 attach 时缓存客户端能力，老客户端不会自动拿到新的 `Ms`
5. 日志里 `PTY OSC52` 有、`OSC52 copied` 没有 → App 侧；两行都没有 → tmux 没发
