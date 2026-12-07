<p align="center">
  <img src="docs/screenshot-light.png" alt="onestation2" width="720">
</p>

<h1 align="center">onestation2</h1>

<p align="center">
  <b>Documents, notes, terminals and remote repos — all in one window.</b><br>
  <i>文件 / 笔记 / 终端 / 远程仓库，一个窗口全搞定</i>
</p>

<p align="center">
  <a href="https://www.deepseek.com/"><img alt="Powered by DeepSeek" src="https://img.shields.io/badge/Powered%20by-DeepSeek-4D6BFE"></a>
  <img alt="macOS 13+" src="https://img.shields.io/badge/macOS-13%2B-black">
  <img alt="Windows x64" src="https://img.shields.io/badge/Windows-x64-0078D4">
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-green">
</p>

<p align="center">
  <a href="README.md">中文</a> · <b>English</b>
</p>

> **Powered by DeepSeek** — the AI assistant defaults to `deepseek-flash` (any OpenAI-compatible endpoint works), and the whole project was built pair-programming with **DeepSeek Harness**.

A ~3 MB native shell (Swift + the system WebView) that opens instantly. The sidebar has two tabs — **Local** and **Remote** — each with its own tree; the right side holds the editor, preview and terminal.

---

## What it does

| Area | Details |
| --- | --- |
| **Documents** | Markdown (GFM, syntax highlighting, relative images), code (CodeMirror 6, 20+ languages), images, CSV/TSV, HTML, PDF, EPUB, Office via Quick Look, audio/video |
| **Editing** | Edit / split / preview modes; **side-by-side split** for two different files (⌘\\, the right pane has its own tab bar); per-file undo history; autosave; inline diagnostics for JSON / sh / py / js |
| **Code navigation** | **⌘-click** a symbol to jump to its definition; right-click for **Go to definition / Find references** (local and remote repos, heuristic-based) |
| **File manager** | Single or dual pane, drag to move, batch rename, folder sizes, Quick Look, archive extraction |
| **Local Git** | When a workspace is a git repo: branch chip `⎇ main ↑n`, M/A/D/?? badges per file, right-click for the Git panel / fetch / pull / push / commit |
| **Terminal** | Local zsh and SSH tabs; saved sessions (group, colour, start directory, password); in-terminal ⌘F search; 8000-line scrollback |
| **Quick commands** | Global command library (name + content only); send straight to a connected SSH shell |
| **Remote workspace** | Mount remote git repos over SSH in the Remote tab; browse, edit and save in place; branch and status badges; git actions; drag to move/copy files |
| **Search** | ⌘⇧F searches file names *and* contents (local + remote) with a `1/12` match counter; **right-click a folder → "Search in this folder"**; ⌘P quick open; ⌘K command palette |
| **AI assistant** | Side panel that auto-attaches the current document (text extracted from PDF/EPUB); rewrite, insert or replace the selection |
| **Encryption** | AES-256-GCM for folders or single files (PBKDF2-SHA256, 210k iterations); auto-locks after 15 idle minutes |
| **Text selection** | Double-click selects a token up to configurable delimiters (space, colon, common punctuation by default); triple-click selects the line; `⌘↑` / `⌘↓` move by whole lines |
| **Appearance** | 101 light/dark themes, 4 file-icon palettes; **three-tier UI font scale with optional content-follow**; a custom context menu that copies `path:line` |

## Security notes

- Markdown **never executes inline HTML**; the page runs under a strict CSP
- The custom URL scheme only serves **allow-listed directories**, so note content cannot read `~/.ssh` and friends
- Writes are gated the same way: only folders you opened (or picked in a dialog) are writable
- SSH passwords live in `~/Library/Application Support/onestation2/ssh-secrets.json` (mode 0600), never in settings or logs
- The AI API key lives in `ai.key` (mode 0600) next to it

## Download & install

| Platform | File | SHA-256 |
| --- | --- | --- |
| macOS 13+ | `onestation2-2.0.2.dmg` | see the release asset |
| Windows x64 | `onestation2-2.0.2-win-x64.zip` (self-contained) | see the release asset |

**macOS:** open the DMG and drag the app into *Applications*. It is ad-hoc signed — on first launch use **right-click → Open**, or clear the quarantine flag:

```bash
xattr -dr com.apple.quarantine /Applications/onestation2.app
```

**Windows:** extract the whole folder and run `onestation2.exe` (no .NET runtime needed). If WebView2 is missing, run `scripts\install-webview2.ps1`; the build is unsigned, so choose "More info → Run anyway" on SmartScreen.

**Upgrading:** the first launch migrates the WebKit data and localStorage from the old bundle id (`app.betternotebook.onestation2` era), so workspaces, sessions and theme are preserved — see [docs/onestation2.md](docs/onestation2.md).

## Build from source

```bash
npm install
./build.sh                  # → build/onestation2.app
./make_dmg.sh               # → release/onestation2-<version>.dmg
./scripts/e2e/run.sh scripts/e2e/smoke.js 2>&1 | grep SUMMARY
```

## Shortcuts

| Keys | Action |
| --- | --- |
| `⌘O` / `⌘P` / `⌘K` | Add folder / quick open / command palette |
| `⌘⇧F` | Global search (names + contents) |
| `⌘F` | Find in document; find in terminal |
| `⌘\` | Toggle side-by-side split |
| `⌘⇧B` / `⌘⇧T` | File manager / new local terminal |
| `⌘⇧A` | AI assistant |
| `⌥⌘N` | Show / hide window globally |
| `⌘ + click` | Go to definition |
| Double / triple click | Select token / select line |

## Changelog

- Per version: [CHANGELOG.md](CHANGELOG.md)
- 2.0.0: Cosmos (star map) removed, project identity unified as onestation2
- 1.0.x: split view, code navigation, search improvements, PDF and scroll-position fixes

## License

MIT
