import { invoke, onEvent, fileURL } from './lib/bridge'
import { initPlatform, isWindows, primary, revealLabel } from './lib/platform'
import { el, clear, debounce } from './lib/dom'
import { icon } from './lib/icons'
import { basename, detectKind, dirname, extname, humanSize, isEditable, joinPath } from './lib/files'
import { displayPath, pathVariants, relativePath } from './lib/paths'
import { identifierAt, pickDefinitions, pickReferences, sortHits, type NavHit } from './lib/nav'
import * as S from './lib/store'
import { checkJSON } from './lib/jsoncheck'
import { getErrors, subscribeErrors } from './lib/errors'
import { readBlame, repoRootOf, commitStat, gitRun, shq } from './lib/git'
import type { BlameInfo } from './editor/editor'
import { errorPanel } from './ui/overlays'
import type { Doc } from './lib/store'
import { Editor, type EditorContextInfo } from './editor/editor'
import { setSelectDelims, DEFAULT_SELECT_DELIMS } from './editor/lineselect'
import { renderPreview, renderEmpty, memoPreviewScroll, resetPreviewDoc, restorePreviewScroll } from './preview/preview'
import { initScrollSync } from './preview/scroll-sync'
import { AIPanel } from './ui/ai'
import { FileBrowser } from './ui/browser'
import { openSettings, openShortcuts, themePalette } from './ui/settings'
import { openQuickCommandManager } from './ui/quickcmd'
import { PreviewSearch } from './ui/preview-search'
import { remoteRootPath } from './ui/sidebar'
import { ctx } from './lib/ctx'
import { uploadFilesToDir } from './ui/remote'
import { downloadWithProgress, uploadWithProgress } from './ui/uploads'

// WKWebView 在部分系统版本上不会按 CSS 刷新光标（手形只在极少数帧出现）。
// 这里把每一帧下鼠标所在元素的计算光标值经桥接推给原生，由 AppKit 直接 set，
// 只在该值变化时发一次，开销可忽略。
function installCursorBridge(): void {
  let last = ''
  let lastAt = 0
  let queued = false
  let defaultTimer = 0
  const send = (shape: string) => {
    last = shape
    lastAt = performance.now()
    invoke('ui.cursor', { shape }).catch(() => {})
  }
  // 切到手形立即生效；切回箭头延迟 80ms 确认，避免鼠标掠过行间缝隙时手/箭头抖动
  const push = (shape: string) => {
    const now = performance.now()
    if (shape === 'default') {
      if (last === 'default' && now - lastAt < 80) return
      if (defaultTimer) return
      defaultTimer = window.setTimeout(() => {
        defaultTimer = 0
        if (last !== 'default') send('default')
      }, 80)
      return
    }
    if (defaultTimer) { window.clearTimeout(defaultTimer); defaultTimer = 0 }
    if (shape === last && now - lastAt < 80) return
    send(shape)
  }
  const normalize = (v: string) => (!v || v === 'auto' ? 'default' : v)
  document.addEventListener('mousemove', (ev) => {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      const t = ev.target as HTMLElement | null
      if (!t || t.nodeType !== 1) { push('default'); return }
      push(normalize(getComputedStyle(t).cursor))
    })
  }, { passive: true })
  window.addEventListener('blur', () => {
    if (defaultTimer) { window.clearTimeout(defaultTimer); defaultTimer = 0 }
    send('default')
  })
}
import { terminalMenu, openTerminalMenuAtCenter, registerRemoteRoots, addRemoteRoot, removeRemoteRoot, remoteRootMenu, gitAction, sshForm, openTerminal, openRemote, remoteSaveQueue } from './ui/sessions'
import { TermSession, applyTerminalFont, applyTerminalTheme, type TermProfile } from './ui/terminal'
import { mountGitPanel } from './ui/gitpanel'
import { Sidebar, type Entry } from './ui/sidebar'
import { renderTabs } from './ui/tabs'
import { termStates, subscribeTermState } from './ui/terminal'
import { applyUiType } from './lib/uitype'
import { THEMES, ICON_SETS, applyTheme } from './ui/theme'
import { toast, prompt, confirmDialog, contextMenu, openPalette, openSheet, type PaletteItem } from './ui/overlays'
import { setClipboardWriter } from './lib/textselect'

const ui: Record<string, any> = {}
let editor: Editor
let editor2: Editor | null = null
let sidebar: Sidebar
let fileIndex: { path: string; name: string; ext: string }[] = []
let editorDocId: string | null = null
let previewDocId = ''
let previewText = ''

/** 只有文档身份/视图/正文真的变了才重建预览，避免自动保存时整块闪一下 */
function updatePreview(force = false): void {
  const doc = S.activeDoc()
  if (!doc) {
    previewSearch?.close()
    if (previewDocId) dropPreviewDom()
    return
  }
  if (doc.view !== 'preview' || !['md', 'csv', 'json'].includes(doc.kind)) previewSearch?.close()
  const show = doc.view !== 'edit' || !doc.editable
  if (!show) {
    previewSearch?.close()
    if (previewDocId) dropPreviewDom()
    return
  }
  if (!force && previewDocId === doc.id && previewText === doc.text) return
  previewDocId = doc.id
  previewText = doc.text
  // 超大文档实时渲染预览会拖慢输入，改为手动触发
  if ((doc.kind === 'md' || doc.kind === 'csv') && doc.text.length > 300_000) {
    dropPreviewDom()
    const box = el('div', { class: 'preview-hold' },
      el('p', {}, `文档较大（${Math.round(doc.text.length / 1024)} KB），已暂停实时预览`),
      el('p', { class: 'dim' }, '继续输入不受影响，需要时点下面的按钮渲染一次'))
    const btn = el('button', { class: 'primary' }, '渲染预览')
    btn.addEventListener('click', () => {
      previewText = ''
      renderPreview(ui.previewHost, doc)
      previewText = doc.text
      previewSearch?.refresh()
    })
    box.append(btn)
    ui.previewHost.append(box)
    return
  }
  renderPreview(ui.previewHost, doc)
  previewSearch?.refresh()
}
let cursor = { line: 1, col: 1, selChars: 0, selLines: 0, lines: 1 }
let lockedRoot: string | null = null
let samplesPath = ''
let aiPanel: AIPanel
let browser: FileBrowser
let previewSearch: PreviewSearch
const terminals = new Map<string, TermSession>()

/** 把所有终端对齐到「当前可见终端」的尺寸：
 *  隐藏标签的容器尺寸为 0，自己 fit 不出来；而 tmux 会把会话按最小客户端渲染，
 *  所以必须把可见终端算出的尺寸推给隐藏的那些，否则切过去只占左上角一块。 */
function syncTerminalSizes(): void {
  let target: { cols: number; rows: number } | null = null
  for (const t of terminals.values()) {
    const h = t.hostEl
    if (h && h.clientWidth > 20 && h.clientHeight > 20) target = t.size
  }
  if (!target) return
  for (const t of terminals.values()) t.applySize(target.cols, target.rows)
}
const ptyCaptures = new Map<string, string>()
// 所有 PTY 的最近输出（含交互式终端），SSH 退出码 255 时用来判断失败原因
const ptyRecent = new Map<string, string>()
const PTY_RECENT_MAX = 6000

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
}

type SshFailure = { kind: 'network' | 'auth' | 'hostkey' | 'config' | 'unknown'; text: string }

/** 按 ssh 的真实报错分类；不要把所有 255 都当成「密码不对」 */
function classifySshFailure(raw: string): SshFailure {
  const s = stripAnsi(raw)
  if (/Connection refused/i.test(s)) {
    return { kind: 'network', text: '目标拒绝连接：端口没有 SSH 服务，或被防火墙/安全策略拒绝' }
  }
  if (/Connection timed out|Operation timed out|No route to host|Network is unreachable/i.test(s)) {
    return { kind: 'network', text: '网络不可达或连接超时' }
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(s)) {
    return { kind: 'hostkey', text: '主机密钥校验失败（known_hosts 变了）' }
  }
  if (/Too many authentication failures/i.test(s)) {
    return { kind: 'auth', text: '认证尝试次数过多（钥匙串里试了太多 key）' }
  }
  if (/Permission denied|Authentication failed/i.test(s)) {
    return { kind: 'auth', text: '认证失败：密码或密钥不正确' }
  }
  if (/Could not resolve hostname/i.test(s)) {
    return { kind: 'config', text: '主机名解析失败' }
  }
  return { kind: 'unknown', text: '连接失败' }
}
let termHost: HTMLElement
let remoteHost: HTMLElement
const remoteBacking = new Map<string, { profile: TermProfile; remote: string }>()
let homeDir = ''
let downloadDir = ''
let downloadsRoot = ''
;(window as any).__bnbRemoteBacking = remoteBacking
let clip: { mode: 'copy' | 'cut'; path: string } | null = null

/* ============================================================
   shell
   ============================================================ */

function buildShell(): void {
  const root = document.getElementById('app')!

  const sideBtn = tbBtn('sidebar', '切换侧边栏  ⌘B', () => toggleSidebar())
  const title = el('div', { class: 'tb-title' })
  const viewSwitch = el('div', { class: 'view-switch' })
  ui.viewSwitch = viewSwitch
  const searchBtn = tbBtn('search', '全局搜索  ⌘⇧F', () => globalSearch())
  const cosmosBtn = tbBtn('star', '星图：把本地工作区看成一个星系  ⌘⇧S', () => void openCosmos())
  ui.cosmosBtn = cosmosBtn
  const aiBtn = tbBtn('sparkles', 'AI 助手  ⌘⇧A', () => aiPanel.toggle())
  ui.aiBtn = aiBtn
  ui.title = title
  ui.sideBtn = sideBtn

  const titlebar = el('header', { class: 'titlebar' },
    sideBtn,
    title,
    el('div', { class: 'spacer' }),
    viewSwitch,
    cosmosBtn,
    aiBtn,
    searchBtn
  )
  // Windows 用网页自绘的窗口按钮；macOS 下这组按钮由 CSS 隐藏
  {
    const actions = el('div', { class: 'win-actions' })
    const mkBtn = (label: string, glyph: string, action: string, danger = false) => {
      const b = el('button', { class: `win-btn${danger ? ' danger' : ''}`, title: label })
      b.append(el('span', {}, glyph))
      b.addEventListener('click', () => invoke('ui.window', { action }).catch(() => {}))
      return b
    }
    actions.append(mkBtn('最小化', '−', 'min'), mkBtn('最大化', '□', 'max'), mkBtn('关闭', '✕', 'close', true))
    titlebar.append(actions)
  }
  ui.titlebar = titlebar

  // 标题栏：单击拖动（移动超过 3px 才真正开始拖，避免吃掉双击），双击缩放
  let press: { x: number; y: number } | null = null
  const draggable = (target: EventTarget | null) => {
    const t = target as HTMLElement | null
    return !!t && !t.closest('button') && !t.closest('.view-switch') && !t.closest('.tb-title')
  }
  titlebar.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || !draggable(ev.target)) return
    press = { x: ev.clientX, y: ev.clientY }
  })
  window.addEventListener('mousemove', (ev) => {
    if (!press) return
    if (Math.abs(ev.clientX - press.x) < 3 && Math.abs(ev.clientY - press.y) < 3) return
    press = null
    invoke('ui.beginDrag').catch(() => {})
  })
  window.addEventListener('mouseup', () => { press = null })
  titlebar.addEventListener('dblclick', (ev) => {
    if (!draggable(ev.target)) return
    invoke('ui.zoomWindow').catch(() => {})
  })

  installCursorBridge()

  sidebar = new Sidebar()

  const resizer = el('div', { class: 'resizer' })
  ui.tabbar = el('div', { class: 'tabbar' })
  ui.tabbar2 = el('div', { class: 'tabbar tabbar-right' })
  ui.editorHost = el('div', { class: 'editor-host' })
  ui.previewHost = el('div', { class: 'preview-host' })
  ui.editorPane = el('div', { class: 'pane editor-pane' }, ui.editorHost)
  ui.previewPane = el('div', { class: 'pane preview-pane' }, ui.previewHost)
  ui.emptyHost = el('div', { class: 'pane', style: { flex: '1', minHeight: '0' } })
  previewSearch = new PreviewSearch(ui.previewPane)
  ui.lockHost = el('div', { class: 'lock', style: { flex: '1', display: 'none' } })
  ui.cosmosHost = el('div', { class: 'cosmos-host' })
  ui.gitHost = el('div', { class: 'pane git-pane', style: { display: 'none' } })

  ui.editorHost2 = el('div', { class: 'editor-host' })
  ui.splitHint = el('div', { class: 'split-hint' }, '分屏：在标签上右键「在右侧打开」')
  ui.splitPane = el('div', { class: 'pane split-pane', style: { display: 'none' } }, ui.editorHost2, ui.splitHint)
  ui.splitDivider = el('div', { class: 'split-divider', style: { display: 'none' } })
  const panes = el('div', { class: 'panes' }, ui.emptyHost, ui.editorPane, ui.previewPane, ui.splitDivider, ui.splitPane, ui.lockHost, ui.cosmosHost, ui.gitHost)
  ui.panes = panes
  ui.statusbar = el('footer', { class: 'statusbar' })
  ui.tabbarRow = el('div', { class: 'tabbar-row' }, ui.tabbar, ui.tabbar2)
  const workspace = el('section', { class: 'workspace' }, ui.tabbarRow, panes, ui.statusbar)
  const main = el('div', { class: 'main' }, sidebar.root, resizer, workspace)

  root.append(titlebar, main)

  document.documentElement.style.setProperty('--sidebar-w', `${S.state.settings.sidebarWidth}px`)
  if (!S.state.settings.sidebarVisible) sidebar.root.classList.add('collapsed')

  wireResizer(resizer)
  editor = new Editor(ui.editorHost)
  // 分栏时编辑区 / 预览区滚动互相同步
  initScrollSync({
    getEditor: () => editor?.view ?? null,
    getScroller: () => ui.previewHost?.querySelector('.preview-scroll') as HTMLElement | null,
    isActive: () => {
      const doc = S.activeDoc()
      return !!doc && doc.view === 'split'
        && !ui.editorPane.classList.contains('hidden')
        && !ui.previewPane.classList.contains('hidden')
    }
  })
  editor.onChange = (text) => {
    const doc = paneDoc('left')
    if (!doc || !doc.editable) return
    S.setText(doc, text)
    doc.checked = false
    scheduleContentUpdate(doc)
    scheduleCheck(doc)
    persistDraft(doc)
  }
  editor.onCursor = (info) => {
    cursor = info
    renderStatus()
    scheduleBlame(paneDoc('left'), info.line)
  }
  editor.onBlameClick = (info) => { void showCommitInfo(info) }
  editor.onContextMenu = (info) => showEditorMenu(info, 'left')
  editor.onMetaClick = (info) => { void runNavigate(paneDoc('left'), identifierAt(info.lineText, info.col), 'def') }
  editor.setWrap(S.state.settings.lineWrap)
  editor2 = new Editor(ui.editorHost2)
  editor2.onChange = (text) => {
    const doc = paneDoc('right')
    if (!doc || !doc.editable) return
    S.setText(doc, text)
    doc.checked = false
    scheduleContentUpdate(doc)
    scheduleCheck(doc)
    persistDraft(doc)
  }
  editor2.onCursor = (info) => {
    cursor = info
    renderStatus()
    scheduleBlame(paneDoc('right'), info.line)
  }
  editor2.onBlameClick = (info) => { void showCommitInfo(info) }
  editor2.onContextMenu = (info) => showEditorMenu(info, 'right')
  editor2.onMetaClick = (info) => { void runNavigate(paneDoc('right'), identifierAt(info.lineText, info.col), 'def') }
  editor2.setWrap(S.state.settings.lineWrap)
  ui.editorPane.addEventListener('mousedown', () => focusSplitPane('left'), true)
  ui.splitPane.addEventListener('mousedown', () => focusSplitPane('right'), true)
  wireSplitDivider(ui.splitDivider)
  aiPanel = new AIPanel({
    getDoc: () => S.activeDoc(),
    getContextText: docContextText,
    getOtherDocs: () => S.state.docs,
    copy: copyText,
    getSelection: () => editor.selectionText(),
    onReplace: (t) => { editor.replaceSelection(t); toast('已替换选中内容') },
    onInsert: (t) => { editor.insertAtCursor(t); toast('已插入到光标处') },
    getSettings: () => S.state.settings,
    openSettings
  })
  panes.append(aiPanel.el)
  browser = new FileBrowser({
    openFile: (p, n) => openFile(p, n),
    openFolderDialog: () => invoke<string | null>('ui.openFolder'),
    moveTo: (src, dir) => moveEntry(src, dir),
    copyTo: async (src, dir) => {
      const dest = await uniquePath(dir, basename(src))
      await invoke('fs.copy', { from: src, to: dest })
      sidebar.invalidate(dir)
      await sidebar.refresh()
      toast('已复制')
    },
    trash: async (p) => { await invoke('fs.trash', { path: p }); sidebar.invalidate(dirname(p)); await sidebar.refresh() },
    rename: async (p) => {
      const name = await prompt({ title: '重命名', label: '新名称', value: basename(p) })
      if (!name) return
      await invoke('fs.rename', { from: p, to: joinPath(dirname(p), name) })
      await browser.refreshAll()
      sidebar.invalidate(dirname(p))
      await sidebar.refresh()
    },
    newFolder: async (dir) => {
      const name = await prompt({ title: '新建文件夹', label: '名称' })
      if (!name) return
      await invoke('fs.mkdir', { path: joinPath(dir, name) })
      await browser.refreshAll()
    },
    reveal: (p) => invoke('ui.reveal', { path: p }),
    quickLook: (p) => invoke('office.quickLook', { path: p }),
    toast,
    menu: (x, y, items) => contextMenu(x, y, items),
    prompt,
    confirm: confirmDialog,
    onClose: () => closeBrowser()
  })
  panes.append(browser.el)
  termHost = el('div', { class: 'term-panes' })
  panes.append(termHost)
  remoteHost = el('div', { class: 'term-panes' })
  panes.append(remoteHost)

  ui.editorHost.style.setProperty('--editor-font-size', `${S.state.settings.fontSize}px`)
  applyUiType(S.state.settings)
  setSelectDelims(S.state.settings.selectDelims || DEFAULT_SELECT_DELIMS)

  for (const [mode, ic, label] of [
    ['edit', 'pencil', '编辑'],
    ['split', 'split', '对比'],
    ['preview', 'eye', '预览']
  ] as const) {
    const b = el('button', { class: 'vs-btn', title: label + '  ⌘E' })
    b.append(icon(ic))
    b.dataset.mode = mode
    b.addEventListener('click', () => {
      const d = S.activeDoc()
      if (d) S.setView(d, mode)
    })
    viewSwitch.append(b)
  }
}

function copyText(text: string, msg = '已拷贝'): void {
  invoke('ui.copy', { text }).then(() => toast(msg)).catch(() => toast('复制失败'))
}

/**
 * 「拷贝路径」菜单项：绝对路径去掉 ssh://<rootId> 前缀，另给一条相对工作区根的。
 * 远程条目在树里用 ssh:// 前缀只是为了区分签名，复制出去没有意义。
 */
function pathMenuItems(p: string): any[] {
  const v = pathVariants(p, S.state.roots, S.state.remoteRoots)
  return [
    { label: '拷贝路径（绝对）', icon: 'file', onClick: () => copyText(v.absolute, '已拷贝绝对路径') },
    { label: '拷贝相对路径', icon: 'file', onClick: () => copyText(v.relative, '已拷贝相对路径') }
  ]
}

// 文档区域（编辑器 / 预览）的复制统一走原生剪贴板，不弹 toast
setClipboardWriter((text) => { invoke('ui.copy', { text }).catch(() => {}) })

function multiMenu(paths: string[], ev: MouseEvent): void {
  contextMenu(ev.clientX, ev.clientY, [
    { label: `${paths[0]?.startsWith('ssh://') ? '永久删除' : '移到废纸篓'}（${paths.length} 项）`, icon: 'trash', danger: true, onClick: async () => {
      let n = 0
      for (const p of paths) {
        try { await invoke('fs.trash', { path: p }); n++ } catch {}
      }
      toast(`已删除 ${n} 项`)
      for (const p of paths) sidebar.invalidate(dirname(p))
      await sidebar.refresh()
    } },
    { label: '拷贝路径（绝对）', icon: 'file', onClick: () => copyText(paths.map((p) => displayPath(p)).join('\n'), `已拷贝 ${paths.length} 条绝对路径`) },
    { label: '拷贝相对路径', icon: 'file', onClick: () => copyText(paths.map((p) => relativePath(p, S.state.roots, S.state.remoteRoots)).join('\n'), `已拷贝 ${paths.length} 条相对路径`) }
  ])
}

function openBrowser(path?: string): void {
  S.openBrowserTab()
  if (path) browser.show(path)
}

function closeBrowser(): void {
  S.closeBrowserTab()
}

/* ---------------- 星图 ---------------- */

let cosmosFrame: HTMLIFrameElement | null = null
let cosmosPort: number | null = null
let cosmosRootsKey = ''
let cosmosParkTimer = 0
/** 卸载后闲置多久关掉 node 服务（它常驻约 85–90MB，什么都不看也占着） */
const COSMOS_IDLE_MS = 3 * 60_000
let cosmosIdleTimer = 0

/** 切走后延迟拆掉星图 iframe：它是一个完整的 web app，常驻会白吃几十兆 */
function parkCosmos(): void {
  if (!cosmosFrame) return
  if (cosmosParkTimer) clearTimeout(cosmosParkTimer)
  cosmosParkTimer = window.setTimeout(() => {
    cosmosParkTimer = 0
    if (S.activeDoc()?.kind === 'cosmos') return
    unmountCosmos()
  }, 30_000)
}

/** 真正卸载星图 iframe（连同它这一页的 JS/DOM 一起释放） */
function unmountCosmos(): void {
  if (cosmosParkTimer) { clearTimeout(cosmosParkTimer); cosmosParkTimer = 0 }
  if (!cosmosFrame) return
  try { cosmosFrame.src = 'about:blank' } catch {}
  cosmosFrame.remove()
  cosmosFrame = null
  cosmosRootsKey = ''
  scheduleCosmosIdleStop()
}

/** 星图关掉后先留着服务（再打开快），闲置超时再停掉进程，把 85MB 还回来 */
function scheduleCosmosIdleStop(): void {
  if (cosmosIdleTimer) clearTimeout(cosmosIdleTimer)
  cosmosIdleTimer = window.setTimeout(() => {
    cosmosIdleTimer = 0
    if (S.activeDoc()?.kind === 'cosmos' || cosmosFrame) return
    invoke('cosmos.stop').catch(() => {})
    cosmosPort = null
  }, COSMOS_IDLE_MS)
}

function cosmosURL(_port: number, roots: string[]): string {
  // 走 betternotebook:// 而不是 http 才能和主界面同源，WebKit 会拦掉跨 scheme 的子框架
  return `betternotebook://cosmos/index.html?embed=1&roots=${encodeURIComponent(JSON.stringify(roots))}`
}

/** 本地工作区目录直接就是星图的星系，不用用户再手动加一遍 */
function mountCosmos(port: number): void {
  if (cosmosIdleTimer) { clearTimeout(cosmosIdleTimer); cosmosIdleTimer = 0 }
  cosmosPort = port
  const roots = (S.state.settings.roots ?? []).slice()
  const key = roots.join('|')
  if (!cosmosFrame) {
    cosmosFrame = document.createElement('iframe')
    cosmosFrame.className = 'cosmos-frame'
    cosmosFrame.setAttribute('allow', 'fullscreen')
    ui.cosmosHost.append(cosmosFrame)
  }
  if (key === cosmosRootsKey && cosmosFrame.getAttribute('src')) return
  cosmosRootsKey = key
  cosmosFrame.src = cosmosURL(port, roots)
}

let cosmosStarting = false

/** 星图标签被激活时确保 iframe 还在：拆掉之后可能是点标签回来的 */
async function ensureCosmosMounted(): Promise<void> {
  if (cosmosFrame) return
  if (cosmosPort) { mountCosmos(cosmosPort); return }
  if (cosmosStarting) return
  cosmosStarting = true
  try {
    const r = await invoke<{ port?: number }>('cosmos.ensure')
    if (r?.port) mountCosmos(r.port)
  } catch (e) {
    toast('星图服务启动失败：' + (e as Error).message)
  } finally {
    cosmosStarting = false
  }
}

async function openCosmos(): Promise<void> {
  S.openCosmosTab()
  syncActive()
  await ensureCosmosMounted()
}

function tbBtn(ic: string, title: string, onClick: () => void): HTMLElement {
  const b = el('button', { class: 'tb-btn', title })
  b.append(icon(ic))
  b.addEventListener('click', onClick)
  return b
}

function wireResizer(resizer: HTMLElement): void {
  resizer.addEventListener('mousedown', (ev) => {
    ev.preventDefault()
    resizer.classList.add('dragging')
    const startX = ev.clientX
    const startW = sidebar.root.getBoundingClientRect().width
    const move = (e: MouseEvent) => {
      const w = Math.min(460, Math.max(150, startW + e.clientX - startX))
      document.documentElement.style.setProperty('--sidebar-w', `${w}px`)
      S.state.settings.sidebarWidth = w
    }
    const up = () => {
      resizer.classList.remove('dragging')
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      S.saveSettings()
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  })
}

/* ============================================================
   rendering
   ============================================================ */

let tabSig = ''

function tabSignature(): string {
  return S.state.docs
    .map((d) => `${d.id}|${d.name}|${d.dirty ? 1 : 0}|${d.locked ? 1 : 0}|${d.issues.length}`)
    .join('~') + '#' + (S.state.activeId ?? '')
    + '#split:' + (S.state.settings.splitEnabled ? S.state.docs.map((d) => (d.group === 'right' ? 'R' : 'L')).join('') : '')
    + ':' + String(S.state.settings.splitRightId) + '#act:' + Array.from(tabActivity).sort().join(',')
    + '#ts:' + S.state.docs.map((d) => d.kind === 'terminal' ? (termStates.get(d.id) ?? '') : '').join(',')
}

// ---------- 行级 git blame ----------
let blameTimer = 0
let blameSeq = 0
const blameCache = new Map<string, { at: number; info: BlameInfo | null }>()
// 只缓存「成功找到的仓库根」，并且带过期时间。
// 以前这里连 null 一起缓存：启动时 remote.register 还是异步的，第一次 blame 必然
// 拿到「远端会话未注册」→ 把 null 永久记在这个目录上，那棵目录之后的 blame 全部失效，
// 表现就是「有的仓库一直不显示、有的正常」。
const repoRootCache = new Map<string, { root: string; at: number }>()
const REPO_ROOT_TTL = 10 * 60_000

async function repoRootCached(dir: string): Promise<string | null> {
  const hit = repoRootCache.get(dir)
  if (hit && Date.now() - hit.at < REPO_ROOT_TTL) return hit.root
  let root = await repoRootOf(dir)
  if (!root) {
    // 会话可能刚启动还没注册完，等一下重试一次；仍失败就返回 null 且**不写缓存**
    await new Promise((r) => setTimeout(r, 800))
    root = await repoRootOf(dir)
  }
  if (!root) return null
  repoRootCache.set(dir, { root, at: Date.now() })
  return root
}

function agoText(ts: number): string {
  if (!ts) return ''
  const d = Math.max(0, Date.now() / 1000 - ts)
  if (d < 60) return '刚刚'
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`
  if (d < 86400 * 30) return `${Math.floor(d / 86400)} 天前`
  if (d < 86400 * 365) return `${Math.floor(d / 86400 / 30)} 个月前`
  return `${Math.floor(d / 86400 / 365)} 年前`
}

/** 把文档路径还原成远端/本地真实绝对路径：ssh://<rootId>/root/dev/x → /root/dev/x */
function absolutePathOf(p: string): string {
  const m = /^ssh:\/\/[^/]+(\/.*)$/.exec(p)
  return m ? m[1] : p
}

async function blameFor(doc: Doc, line: number): Promise<BlameInfo | null> {
  if (!doc.path || !doc.editable) return null
  const dir = dirname(doc.path)
  const root = await repoRootCached(dir)
  if (!root) return null
  const rootClean = root.replace(/\/$/, '')
  // git 返回的是仓库根的绝对路径，而文档路径可能带 ssh://<rootId> 前缀，先剥掉再比
  const abs = absolutePathOf(doc.path)
  // macOS 上 /tmp、/var 实际是 /private 下的软链，git 会把路径解析成 /private/...
  const samePath = (a: string, b: string) => {
    if (a === b) return true
    const strip = (x: string) => x.replace(/^\/private(?=\/(tmp|var|etc)\b)/, '')
    return strip(a) === strip(b)
  }
  if (!samePath(abs, rootClean) && !abs.startsWith(rootClean + '/') && !samePath(abs.slice(0, rootClean.length), rootClean)) return null
  if (abs.length <= rootClean.length + 1) return null
  const key = `${rootClean}|${abs}|${doc.mtime}|${line}`
  const hit = blameCache.get(key)
  if (hit && Date.now() - hit.at < 300_000) return hit.info
  // git 的 cwd 是这个文件所在的目录，所以路径要给「文件名」；
  // 以前传的是仓库相对路径，git 会再拼一次 cwd，变成 configs/rules/configs/rules/x.yaml 直接报错
  const b = await readBlame(dir, basename(abs), line)
  let info: BlameInfo | null = null
  if (b) {
    const when = b.uncommitted ? '未提交' : agoText(b.time)
    const summ = b.summary.length > 40 ? b.summary.slice(0, 40) + '…' : b.summary
    const text = b.uncommitted ? '未提交' : `${b.author} · ${when}${summ ? ' · ' + summ : ''}`
    const title = b.uncommitted
      ? '这行还没有提交'
      : `作者：${b.author}\n时间：${new Date(b.time * 1000).toLocaleString()}\n提交：${b.hash}\n摘要：${b.summary}\n（点击查看提交详情）`
    info = { line, text, title, hash: b.hash }
  }
  blameCache.set(key, { at: Date.now(), info })
  return info
}

function scheduleBlame(doc: Doc | null, line: number): void {
  const seq = ++blameSeq
  if (blameTimer) clearTimeout(blameTimer)
  if (!doc || doc.view === 'preview' || !doc.path || !doc.editable) {
    editor.setBlame(null)
    return
  }
  blameTimer = window.setTimeout(() => {
    blameFor(doc, line)
      .then((info) => { if (seq === blameSeq) editor.setBlame(info) })
      .catch(() => { if (seq === blameSeq) editor.setBlame(null) })
  }, 220)
}

async function showCommitInfo(info: BlameInfo): Promise<void> {
  const doc = S.activeDoc()
  if (!doc?.path) return
  const root = await repoRootCached(dirname(doc.path))
  if (!root) return
  // root 是 git 返回的裸绝对路径；远端仓库必须补回 ssh://<rootId> 前缀才能进对会话
  const abs = absolutePathOf(doc.path)
  const prefix = abs && doc.path.endsWith(abs) ? doc.path.slice(0, doc.path.length - abs.length) : ''
  const run = await commitStat(prefix + root, info.hash)
  openSheet(`提交 ${info.hash.slice(0, 8)}`, (body, close) => {
    body.append(el('pre', { class: 'git-commit-detail' }, run.stdout || run.stderr || '没有输出'))
    const bar = el('div', { class: 'git-commit-bar' })
    const btn = el('button', { class: 'term-file-btn' }, '关闭')
    btn.addEventListener('click', close)
    bar.append(btn)
    body.append(bar)
  }, 760)
}

/** 后台终端有新输出：标签闪一下，并留一个圆点直到点开 */
const tabActivity = new Set<string>()
const tabActivityAt = new Map<string, number>()

function markTabActivity(id: string): void {
  if (id === S.state.activeId) return
  const now = Date.now()
  // 连续输出（如 tail -f）不要每秒重绘：1.5 秒内只闪一次
  if (now - (tabActivityAt.get(id) ?? 0) < 1500) return
  tabActivityAt.set(id, now)
  tabActivity.add(id)
  renderTabsBar()
}

function clearTabActivity(id: string): void {
  if (!tabActivity.delete(id)) return
  tabActivityAt.delete(id)
  renderTabsBar()
}

function renderTabsBar(): void {
  const sig = tabSignature()
  if (sig === tabSig) return
  tabSig = sig
  const s = S.state.settings
  const leftDocs = s.splitEnabled ? S.state.docs.filter((d) => groupOf(d) === 'left') : S.state.docs
  const rightDocs = s.splitEnabled ? S.state.docs.filter((d) => groupOf(d) === 'right') : []
  const splitOn = s.splitEnabled && rightDocs.length > 0
  ui.tabbarRow.classList.toggle('split', splitOn)
  ui.splitPane && (ui.splitPane.style.display = splitOn ? 'flex' : 'none')
  renderTabs(ui.tabbar, leftDocs, S.state.activeId, {
    select: (id) => {
      clearTabActivity(id)
      const doc = docById(id)
      if (doc && s.splitEnabled && groupOf(doc) === 'right') {
        s.splitRightId = id
        s.splitFocus = 'right'
      } else {
        s.splitLeftId = id
        s.splitFocus = 'left'
      }
      S.setActive(id)
    },
    close: (id) => closeTab(id),
    newTab: () => newUntitled(),
    closeMenu: (id, ev) => tabMenu(id, ev),
    move: (id, beforeId) => S.moveDoc(id, beforeId)
  }, tabActivity, termStates, { showAdd: !splitOn })
  if (splitOn) {
    renderTabs(ui.tabbar2, rightDocs, S.state.activeId, {
      select: (id) => {
        clearTabActivity(id)
        const doc = docById(id)
        if (doc) { s.splitRightId = id; s.splitFocus = 'right' }
        S.setActive(id)
      },
      close: (id) => closeTab(id),
      newTab: () => {
        newUntitled()
        const d = S.activeDoc()
        if (d && d.editable) {
          d.group = 'right'
          s.splitRightId = d.id
          s.splitFocus = 'right'
          S.saveSettings()
          syncActive()
        }
      },
      closeMenu: (id, ev) => tabMenu(id, ev),
      move: (id, beforeId) => S.moveDoc(id, beforeId)
    }, tabActivity, termStates, { showAdd: true })
  }
}

/* ---------------- 左右分屏（两个标签组） ---------------- */

let leftPaneDocId = ''
let rightPaneDocId = ''

function paneDoc(side: 'left' | 'right'): Doc | null {
  if (!S.state.settings.splitEnabled) return side === 'left' ? S.activeDoc() : null
  return docById(side === 'left' ? leftPaneDocId : rightPaneDocId)
}

function docById(id: string | null | undefined): Doc | null {
  if (!id) return null
  return S.state.docs.find((d) => d.id === id) ?? null
}

function groupOf(doc: Doc): 'left' | 'right' {
  return S.state.settings.splitEnabled && doc.group === 'right' ? 'right' : 'left'
}

function splitGroupDocs(side: 'left' | 'right'): Doc[] {
  if (!S.state.settings.splitEnabled) return side === 'left' ? S.state.docs.slice() : []
  return S.state.docs.filter((d) => groupOf(d) === side)
}

/** 分屏右栏当前显示哪个文档（保持各自组内的 active，不跟着左栏变） */
function splitRightDoc(): Doc | null {
  const s = S.state.settings
  if (!s.splitEnabled) return null
  const group = splitGroupDocs('right')
  const active = docById(s.splitRightId)
  if (active && groupOf(active) === 'right') return active
  return group[0] ?? null
}

/** 分屏左栏当前显示哪个文档 */
function splitLeftDoc(): Doc | null {
  const s = S.state.settings
  const active = S.activeDoc()
  if (active && groupOf(active) === 'left') return active
  const remembered = docById(s.splitLeftId)
  if (remembered && S.state.docs.includes(remembered) && groupOf(remembered) === 'left') return remembered
  return splitGroupDocs('left')[0] ?? null
}

function focusSplitPane(side: 'left' | 'right'): void {
  const s = S.state.settings
  if (!s.splitEnabled || s.splitFocus === side) return
  s.splitFocus = side
  const doc = side === 'left' ? splitLeftDoc() : splitRightDoc()
  if (doc && S.state.activeId !== doc.id) S.setActive(doc.id)
  else { S.saveSettings(); renderTabsBar() }
}

function applySplitRatio(): void {
  const r = Math.min(0.75, Math.max(0.25, Number(S.state.settings.splitRatio) || 0.5))
  ui.panes.style.setProperty('--split-left', `${Math.round(r * 100)}%`)
  ui.tabbarRow?.style.setProperty('--split-left', `${Math.round(r * 100)}%`)
}

function enableSplit(id: string): void {
  const s = S.state.settings
  const doc = docById(id)
  if (!doc) return
  if (!doc.editable) { toast('只有文本文件可以分屏'); return }
  if (!s.splitEnabled) {
    const leftDocs = S.state.docs.filter((d) => d.editable && d.id !== id && groupOf(d) === 'left')
    if (!leftDocs.length) { toast('先把要留在左侧的标签准备好，再分屏'); return }
    s.splitEnabled = true
    // 左栏优先放“点这个标签之前”在看的那份；没有就取列表里第一个
    const prev = docById(prevActiveId)
    const active = S.activeDoc()
    s.splitLeftId = prev && prev.id !== id && prev.editable ? prev.id
      : (active && active.id !== id && active.editable ? active.id : leftDocs[0].id)
  }
  doc.group = 'right'
  s.splitRightId = doc.id
  s.splitFocus = 'right'
  S.saveSettings()
  applySplitRatio()
  S.setActive(doc.id)
  toast('已分屏到右侧（⌘\\ 关闭）', 1600)
}

function disableSplit(): void {
  const s = S.state.settings
  for (const d of S.state.docs) if (d.group === 'right') d.group = 'left'
  s.splitEnabled = false
  s.splitLeftId = null
  s.splitRightId = null
  s.splitFocus = 'left'
  leftPaneDocId = ''
  rightPaneDocId = ''
  // 分屏期间主编辑器显示的是左栏文档，而 activeId 可能指向右栏；
  // 这里清掉缓存，让 syncActive 把编辑器切回当前标签对应的文档
  editorDocId = null
  S.saveSettings()
  ui.splitPane.style.display = 'none'
  ui.splitDivider.style.display = 'none'
  syncActive()
  toast('已关闭分屏', 1200)
}

function toggleSplitForActive(): void {
  const s = S.state.settings
  if (s.splitEnabled) { disableSplit(); return }
  const active = S.activeDoc()
  if (!active || !active.editable) { toast('只有文本文件可以分屏'); return }
  enableSplit(active.id)
}

function wireSplitDivider(el: HTMLElement): void {
  el.addEventListener('mousedown', (ev) => {
    ev.preventDefault()
    const box = ui.panes.getBoundingClientRect()
    const move = (e: MouseEvent) => {
      const r = Math.min(0.75, Math.max(0.25, (e.clientX - box.left) / box.width))
      S.state.settings.splitRatio = r
      applySplitRatio()
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      S.saveSettings()
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  })
}

/** 渲染分屏；返回 true 表示当前处于分屏模式 */
function renderSplitMode(): boolean {
  const s = S.state.settings
  const left = splitLeftDoc()
  const right = splitRightDoc()
  if (!s.splitEnabled || !left || !right || left.id === right.id || !left.editable || !right.editable) {
    ui.splitPane.style.display = 'none'
    ui.splitDivider.style.display = 'none'
    ui.panes.classList.remove('split')
    return false
  }
  s.splitLeftId = left.id
  s.splitRightId = right.id
  ui.panes.classList.add('split')
  applySplitRatio()
  ui.splitDivider.style.display = 'block'
  ui.splitPane.style.display = 'flex'
  leftPaneDocId = left.id
  rightPaneDocId = right.id
  editorDocId = left.id
  editor?.setDoc(left)
  editor2?.setDoc(right)
  ui.editorHost2.style.display = ''
  ui.splitHint.style.display = 'none'
  ui.emptyHost.classList.add('hidden')
  ui.lockHost.style.display = 'none'
  ui.editorPane.classList.remove('hidden')
  ui.previewPane.classList.add('hidden')
  if (termHost) termHost.style.display = 'none'
  if (remoteHost) remoteHost.style.display = 'none'
  if (ui.gitHost) ui.gitHost.style.display = 'none'
  browser?.hide()
  ui.viewSwitch.style.display = ''
  updateTreeActive()
  renderStatus()
  renderTitle()
  return true
}

/* ---------------- 轻量符号跳转 ---------------- */

interface NavTarget { kind: 'local' | 'remote'; root: string; profile?: TermProfile }

function navTargetFor(doc: Doc): NavTarget | null {
  const p = doc.path || ''
  if (!p) return null
  if (p.startsWith('ssh://')) {
    const id = p.slice('ssh://'.length).split('/')[0]
    const rr = (S.state.remoteRoots ?? []).find((r) => r.id === id)
      ?? (S.state.remoteRoots ?? []).find((r) => p.startsWith(remoteRootPath(r) + '/'))
    if (!rr) return null
    return {
      kind: 'remote', root: rr.path,
      profile: { id: rr.id, name: rr.name, kind: 'ssh', host: rr.host, port: rr.port, user: rr.user, hasPassword: !!rr.secretId }
    }
  }
  const roots = S.state.roots.filter((r) => p === r || p.startsWith(r + '/')).sort((a, b) => b.length - a.length)
  return { kind: 'local', root: roots[0] ?? dirname(p) }
}

async function collectNavHits(doc: Doc, word: string): Promise<NavHit[]> {
  const t = navTargetFor(doc)
  if (!t) return []
  if (t.kind === 'remote' && t.profile) {
    const absRoot = t.root.replace(/\/+$/, '')
    const res = await invoke<any>('remote.grep', {
      ...remoteTargetForProfile(t.profile), path: absRoot, query: word, limit: 200, caseSensitive: true
    }).catch(() => null)
    return (res?.hits ?? []).map((h: any) => ({
      path: `ssh://${t.profile!.id}${absRoot}/${h.rel}`,
      name: String(h.rel).split('/').pop() || h.rel,
      line: Number(h.line) || 0,
      preview: String(h.text || ''),
      remote: true,
      profile: t.profile,
      abs: `${absRoot}/${h.rel}`
    }))
  }
  const res = await invoke<any[]>('fs.search', {
    root: t.root, query: word, limit: 200, caseSensitive: true, namesOnly: false, budget: 12
  }).catch(() => [])
  return (res ?? []).filter((h) => h.kind === 'content').map((h) => ({
    path: h.path, name: h.name, line: Number(h.line) || 0, preview: String(h.preview || '')
  }))
}

async function openNavHit(hit: NavHit): Promise<void> {
  if (hit.remote) {
    await openRemoteSearchHit(hit)
    if (hit.line > 1) setTimeout(() => { editor.scrollToLine(hit.line) }, 900)
    return
  }
  await openFile(hit.path)
  if (hit.line > 1) setTimeout(() => { editor.scrollToLine(hit.line) }, 250)
}

/** 候选多于一个时弹一个小列表 */
function showNavPicker(title: string, hits: NavHit[]): void {
  const list = el('div', { class: 'list' })
  let sel = 0
  const render = () => {
    clear(list)
    hits.forEach((hit, i) => {
      const row = el('div', { class: 'search-hit' + (i === sel ? ' sel' : '') })
      const top = el('div', { class: 'top' })
      const ic = el('div', { class: 'ic' })
      ic.append(icon(hit.remote ? 'external' : 'file'))
      top.append(ic, el('span', {}, hit.name), el('span', { class: 'ln' }, `:${hit.line}`))
      top.append(el('span', { class: 'pth', style: { marginLeft: 'auto', color: 'var(--fg-3)', fontSize: '10.5px' } },
        hit.remote ? (hit.abs || '').replace(/^.*\/([^/]+\/[^/]+)$/, '$1') : hit.path.replace(/^.*\/([^/]+\/[^/]+)$/, '$1')))
      const pv = el('div', { class: 'pv' }, (hit.preview || '').trim().slice(0, 160))
      row.append(top, pv)
      row.addEventListener('click', () => { close(); void openNavHit(hit) })
      list.append(row)
    })
    list.children[sel]?.scrollIntoView({ block: 'nearest' })
  }
  const panel = el('div', { class: 'palette' }, el('div', { class: 'empty-row' }, title), list)
  const scrim = el('div', { class: 'scrim', style: { alignItems: 'flex-start' } }, panel)
  document.body.append(scrim)
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') { ev.preventDefault(); close() }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); sel = Math.min(sel + 1, hits.length - 1); render() }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); sel = Math.max(sel - 1, 0); render() }
    else if (ev.key === 'Enter') { ev.preventDefault(); const h = hits[sel]; if (h) { close(); void openNavHit(h) } }
  }
  const close = () => { scrim.remove(); document.removeEventListener('keydown', onKey, true) }
  document.addEventListener('keydown', onKey, true)
  scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim) close() })
  render()
}

async function runNavigate(doc: Doc | null, word: string, mode: 'def' | 'ref'): Promise<void> {
  if (!doc || !word) { toast('把光标放在一个标识符上再试'); return }
  const all = await collectNavHits(doc, word)
  const ext = (doc.ext || '').toLowerCase()
  const hits = sortHits(mode === 'def' ? pickDefinitions(all, ext, word) : pickReferences(all, word), doc.path)
  if (!hits.length) {
    toast(mode === 'def' ? `没有找到「${word}」的定义` : `没有找到「${word}」的引用`)
    return
  }
  if (mode === 'def' && hits.length === 1) { void openNavHit(hits[0]); return }
  showNavPicker(mode === 'def' ? `「${word}」的定义（${hits.length}）` : `「${word}」的引用（${hits.length}）`, hits)
}

/** 编辑器里的右键菜单：替代 macOS 的系统菜单（原生菜单会被我们 preventDefault 掉） */
function showEditorMenu(info: EditorContextInfo, side: 'left' | 'right' = 'left'): void {
  const doc = paneDoc(side) ?? S.activeDoc()
  const items: any[] = []
  const line = info.line
  if (doc?.path) {
    const { absolute, relative } = pathVariants(doc.path, S.state.roots, S.state.remoteRoots ?? [])
    items.push({ header: true, label: `${basename(doc.path)} · 第 ${line} 行` })
    // 和 VS Code / JetBrains 的「复制路径 + 行号」一致：主项是最常用的相对路径
    items.push({
      label: '复制位置（路径:行号）', icon: 'copy', sub: `${relative}:${line}`,
      onClick: () => copyText(`${absolute}:${line}`, `已复制 ${relative}:${line}`)
    })
    items.push({
      label: '复制绝对路径与行号', icon: 'file',
      onClick: () => copyText(`${absolute}:${line}`, '已复制绝对路径')
    })
    items.push({ label: '复制文件名与行号', icon: 'file', onClick: () => copyText(`${basename(doc.path)}:${line}`, '已复制文件名') })
    items.push({ sep: true })
  } else {
    items.push({ header: true, label: `临时文件 · 第 ${line} 行` })
  }
  const word = identifierAt(info.lineText, info.col)
  items.push({ label: '跳转到定义', icon: 'search', disabled: !word, onClick: () => { void runNavigate(doc, word, 'def') } })
  items.push({ label: '查找引用', icon: 'search', disabled: !word, onClick: () => { void runNavigate(doc, word, 'ref') } })
  items.push({ sep: true })
  items.push({ label: '复制此行内容', icon: 'file', onClick: () => copyText(info.lineText, '已复制本行') })
  items.push({
    label: '复制选中内容', icon: 'copy', disabled: !info.hasSelection,
    onClick: () => copyText(editor.selectionText(), '已复制选中内容')
  })
  items.push({ sep: true })
  items.push({
    label: '剪切', icon: 'cut', disabled: !info.hasSelection,
    onClick: () => { const t = editor.cutSelection(); if (t) copyText(t, '已剪切') }
  })
  items.push({
    label: '复制', icon: 'copy', disabled: !info.hasSelection,
    onClick: () => copyText(editor.selectionText(), '已复制')
  })
  items.push({
    label: '粘贴', icon: 'paste',
    onClick: () => {
      invoke<string>('ui.paste').then((t) => { if (t) editor.replaceSelection(t) }).catch(() => {})
    }
  })
  if (doc?.path && !doc.path.startsWith('ssh://')) {
    items.push({ sep: true })
    items.push({ label: '在 Finder 中显示', icon: 'external', onClick: () => invoke('ui.reveal', { path: doc!.path }) })
  }
  contextMenu(info.x, info.y, items)
}

async function closeTab(id: string): Promise<void> {
  const s = S.state.settings
  const wasSplit = s.splitEnabled
  const ok = await S.closeDoc(id)
  if (wasSplit) {
    const right = splitGroupDocs('right')
    const left = splitGroupDocs('left')
    if (!right.length) { disableSplit(); return }
    if (!left.length) { const first = right[0]; first.group = 'left'; s.splitLeftId = first.id }
    if (!docById(s.splitRightId)) s.splitRightId = right[0].id
    if (!docById(s.splitLeftId)) s.splitLeftId = splitGroupDocs('left')[0]?.id ?? null
    S.saveSettings()
  }
  if (!ok) toast('标签页已锁定，右键解锁后再关闭')
}

// Git 标签页：每个仓库一个面板，切走再切回来状态保留
const gitTabs = new Map<string, HTMLElement>()

function mountGitTab(doc: Doc): void {
  for (const id of Array.from(gitTabs.keys())) {
    if (!S.state.docs.some((d) => d.id === id)) {
      gitTabs.get(id)?.remove()
      gitTabs.delete(id)
    }
  }
  if (!gitTabs.has(doc.id)) {
    const box = el('div', { class: 'git-panel-root' })
    ui.gitHost.append(box)
    gitTabs.set(doc.id, box)
    mountGitPanel(box, doc.gitPath ?? '', doc.gitTitle ?? doc.name)
  }
  // 只显示当前标签页的面板：以前所有面板都挂在同一个容器里，
  // 于是多开几个仓库就会看到好几套「分支/变更/提交信息」叠在一起。
  for (const [id, box] of gitTabs) box.style.display = id === doc.id ? 'flex' : 'none'
}

/** 切到不用预览的视图（终端 / 远端 / Git / 星图）时，把上一份文档渲染出来的 DOM 丢掉。
 *  它会在切回去时重建，留着只是白占内存。
 *  注意：必须同时清掉 updatePreview 的缓存标记，否则切回来时会命中
 *  「previewDocId === doc.id && previewText === doc.text」的短路，预览直接空白。 */
/** 丢掉预览 DOM 的统一入口：先记滚动位置，再清 DOM 和文档标记。
 *  直接 clear() 会留下陈旧的 __docId，下次渲染会拿「清空后的 0」当下次位置。 */
function dropPreviewDom(): void {
  if (!ui.previewHost) return
  memoPreviewScroll(ui.previewHost)
  resetPreviewDoc(ui.previewHost)
  ui.previewHost.innerHTML = ''
  previewDocId = ''
  previewText = ''
}

function releasePreviewDom(): void {
  if (!ui.previewHost) return
  if (!ui.previewHost.childElementCount && !previewDocId) return
  // 先把滚动位置记进 memo，再丢 DOM；否则清空后的 0 会被当成「上次位置」
  memoPreviewScroll(ui.previewHost)
  resetPreviewDoc(ui.previewHost)
  ui.previewHost.innerHTML = ''
  previewDocId = ''
  previewText = ''
}

function syncActive(): void {
  const doc = S.activeDoc()
  if (renderSplitMode()) { renderTabsBar(); return }
  // 切走之前先记住预览的滚动位置：预览面板会被 display:none，
  // 再显示回来 scrollTop 就是 0 了（md ↔ 编辑器标签切换会踩到）
  if (!ui.previewPane.classList.contains('hidden')) memoPreviewScroll(ui.previewHost)
  renderTabsBar()
  ui.tabbar.style.display = 'flex'
  const isBrowser = doc?.kind === 'browser'
  const isCosmos = doc?.kind === 'cosmos'
  const isTerm = doc?.kind === 'terminal'
  const isRemote = doc?.kind === 'sftp'
  const isGit = doc?.kind === 'git'
  if (ui.gitHost) ui.gitHost.style.display = 'none'
  if (remoteHost) {
    remoteHost.style.display = isRemote ? 'flex' : 'none'
    // 必须用 ctx.remotePanels：openRemote() 把新面板写进 ctx.remotePanels，
    // 若这里用另一个 Map，旧面板永远不会被隐藏，多个面板会在 vertical term-panes 里上下分栏。
    for (const [id, p] of ctx.remotePanels) p.el.style.display = id === doc?.id ? 'flex' : 'none'
  }
  if (isRemote) {
    if (browser?.visible()) browser.hide()
    if (termHost) termHost.style.display = 'none'
    ui.editorPane.classList.add('hidden')
    ui.previewPane.classList.add('hidden')
    ui.emptyHost.classList.add('hidden')
    ui.lockHost.style.display = 'none'
    ui.viewSwitch.style.display = 'none'
    releasePreviewDom()
    updateTreeActive()
    renderStatus()
    renderTitle()
    return
  }
  if (termHost) {
    if (isTerm) releasePreviewDom()
    termHost.style.display = isTerm ? 'flex' : 'none'
    for (const [id, t] of terminals) t.el.style.display = id === doc?.id ? 'flex' : 'none'
  }
  if (isGit && doc) {
    if (browser?.visible()) browser.hide()
    if (termHost) termHost.style.display = 'none'
    ui.editorPane.classList.add('hidden')
    ui.previewPane.classList.add('hidden')
    ui.emptyHost.classList.add('hidden')
    ui.lockHost.style.display = 'none'
    ui.viewSwitch.style.display = 'none'
    aiPanel.el.style.display = 'none'
    ui.gitHost.style.display = 'flex'
    releasePreviewDom()
    mountGitTab(doc)
    updateTreeActive()
    renderStatus()
    renderTitle()
    return
  }
  if (isTerm) {
    if (browser?.visible()) browser.hide()
    ui.editorPane.classList.add('hidden')
    ui.previewPane.classList.add('hidden')
    ui.emptyHost.classList.add('hidden')
    ui.lockHost.style.display = 'none'
    ui.viewSwitch.style.display = 'none'
    const s = doc ? terminals.get(doc.id) : null
    s?.mount()
    window.setTimeout(syncTerminalSizes, 120)
    setTimeout(() => s?.focus(), 30)
    updateTreeActive()
    renderStatus()
    renderTitle()
    return
  }
  if (isCosmos) {
    if (browser?.visible()) browser.hide()
    if (termHost) termHost.style.display = 'none'
    ui.editorPane.classList.add('hidden')
    ui.previewPane.classList.add('hidden')
    ui.emptyHost.classList.add('hidden')
    ui.lockHost.style.display = 'none'
    aiPanel.el.style.display = 'none'
    ui.viewSwitch.style.display = 'none'
    ui.cosmosHost.classList.add('on')
    releasePreviewDom()
    if (!cosmosFrame) void ensureCosmosMounted()
    updateTreeActive()
    renderStatus()
    renderTitle()
    return
  }
  ui.cosmosHost.classList.remove('on')
  parkCosmos()

  if (isBrowser) {
    browser.show()
    ui.editorPane.classList.add('hidden')
    ui.previewPane.classList.add('hidden')
    ui.emptyHost.classList.add('hidden')
    ui.lockHost.style.display = 'none'
    aiPanel.el.style.display = 'none'
    ui.viewSwitch.style.display = 'none'
    updateTreeActive()
    renderStatus()
    renderTitle()
    return
  }
  if (aiPanel?.visible()) aiPanel.el.style.display = 'flex'
  if (browser?.visible()) browser.hide()

  if (!S.state.docs.length && !ui.tabbar.querySelector('.tab-hint')) {
    ;(ui.tabbar.querySelector('.tab-scroll') ?? ui.tabbar)
      .append(el('div', { class: 'tab-hint' }, '双击空白处新建临时文件  ⌘N'))
  }
  if (!ui.tabbar.dataset.wired) {
    ui.tabbar.dataset.wired = '1'
    // 双击标签栏空白处才建新文件。以前是单击，点视图切换按钮时手一歪落在空白处就会多出一个 tab。
    // 注意：标签现在装在 .tab-scroll 里（712c3f8 为了溢出可滚），空白区的 target 是它而不是 .tabbar，
    // 所以判定要同时接受这两者；标签本身、＋ 按钮、以及任何其它元素都不算（热区严格限制在标签栏）。
    const isBlankTabbar = (node: EventTarget | null): boolean => {
      const el = node as HTMLElement | null
      if (!el || !el.closest) return false
      // 必须真的在标签栏里（防止冒泡自编辑器/预览的极端情况）
      if (!ui.tabbar.contains(el)) return false
      // 标签、关闭按钮、＋ 按钮上双击一律不建
      if (el.closest('.tab, .tab-add')) return false
      // 空白区 = 标签栏本身 / 内层滚动容器 / 空态提示
      return el === ui.tabbar || !!el.closest('.tab-scroll, .tab-hint')
    }
    ui.tabbar.addEventListener('dblclick', (ev: MouseEvent) => {
      if (!isBlankTabbar(ev.target)) return
      newUntitled()
    })
  }

  if ((doc?.id ?? null) !== editorDocId) {
    editor.setDoc(doc)
    editorDocId = doc?.id ?? null
    // 切换文件/切回标签时，光标通常没动，也要补一次 blame（否则行尾标注要等移动光标才出现）
    const line = doc && doc.editable ? editor.currentLine() : 1
    scheduleBlame(doc, line)
  }

  const showEditor = !!doc && doc.editable && doc.view !== 'preview'
  const showPreview = !!doc && (doc.view !== 'edit' || !doc.editable)
  const locked = !!lockedRoot

  ui.emptyHost.classList.toggle('hidden', !!doc || locked)
  ui.lockHost.style.display = locked ? 'flex' : 'none'
  ui.editorPane.classList.toggle('hidden', !showEditor || locked)
  ui.previewPane.classList.toggle('hidden', !showPreview || locked)
  ui.previewPane.classList.toggle('solo', showPreview && !showEditor)

  if (!doc && !locked) {
    const recents = S.state.settings.recent.map((p) => ({ path: p, name: basename(p) }))
    renderEmpty(ui.emptyHost, openFolder, recents, openWorkspace, samplesPath ? () => openWorkspace(samplesPath) : undefined)
    dropPreviewDom()
  }

  if (doc && !locked) updatePreview()
  // updatePreview 命中缓存短路时不会再设滚动位置，这里补一次（面板已显示，scrollTop 才能生效）
  if (showPreview && !locked) restorePreviewScroll(ui.previewHost)

  const canSwitch = !!doc && doc.editable
  ui.viewSwitch.style.display = canSwitch ? 'flex' : 'none'
  for (const b of Array.from(ui.viewSwitch.children) as HTMLElement[]) {
    b.classList.toggle('active', !!doc && b.dataset.mode === doc.view)
  }

  if (doc) editor.setIssues(doc.path, doc.issues)
  updateTreeActive()
  renderStatus()
  renderTitle()
  aiPanel?.sync()
}

function tabMenu(id: string, ev: MouseEvent): void {
  const idx = S.state.docs.findIndex((d) => d.id === id)
  const doc = S.state.docs[idx]
  if (!doc) return
  const termSession = ctx.terminals.get(doc.id)
  const remotePanel = ctx.remotePanels.get(doc.id)
  const dup: any[] = []
  if (termSession) {
    dup.push({ label: '复制标签页（新会话）', icon: 'copy', onClick: () => openTerminal(termSession.profile) })
  } else if (remotePanel) {
    dup.push({ label: '复制标签页', icon: 'copy', onClick: () => openRemote(remotePanel.profile) })
  }

  contextMenu(ev.clientX, ev.clientY, [
    doc.locked
      ? { label: '解锁标签页', icon: 'unlock', onClick: () => { doc.locked = false; S.setActive(doc.id) } }
      : { label: '锁定标签页', icon: 'lock', onClick: () => { doc.locked = true; S.setActive(doc.id) } },
    ...dup,
    ...(dup.length ? [{ sep: true }] : []),
    ...(doc.editable
      ? [
          ...(groupOf(doc) === 'right'
            ? [
                { label: '关闭分屏', icon: 'split', sub: '⌘\\', onClick: () => disableSplit() },
                { label: '移到左栏', icon: 'arrow-left', onClick: () => {
                    doc.group = 'left'
                    S.state.settings.splitRightId = splitGroupDocs('right')[0]?.id ?? null
                    S.saveSettings()
                    S.setActive(doc.id)
                  } }
              ]
            : [{ label: S.state.settings.splitEnabled ? '在右侧打开' : '在右侧打开（分屏）', icon: 'split', sub: '⌘\\', onClick: () => enableSplit(id) }]),
          { sep: true }
        ]
      : []),
    { label: '关闭', icon: 'close', sub: '⌘W', onClick: () => closeTab(id) },
    { label: '关闭其他', onClick: () => closeOthers(id) },
    { label: '关闭右侧所有标签', onClick: () => closeRight(id) },
    { sep: true },
    ...(doc.path ? [] : [{ label: '保存…', icon: 'check', sub: '⌘S', onClick: () => saveAsDoc(doc) }]),
    ...pathMenuItems(doc.path),
    {
      label: '拷贝文件名',
      onClick: () => copyText(doc.name, '已拷贝文件名')
    },
    ...(doc.path && !doc.path.startsWith('ssh://')
      ? [{ label: revealLabel(), icon: 'external', onClick: () => invoke('ui.reveal', { path: doc.path! }) }]
      : [])
  ])
}

function closeOthers(id: string): void {
  for (const d of S.state.docs.slice()) if (d.id !== id) S.closeDoc(d.id)
}

function closeRight(id: string): void {
  const idx = S.state.docs.findIndex((d) => d.id === id)
  if (idx < 0) return
  const victims = S.state.docs.slice(idx + 1).map((d) => d.id)
  for (const v of victims) S.closeDoc(v)
}

const persistDraft = debounce((explicit?: Doc) => {
  const d = explicit ?? S.activeDoc()
  if (d && d.text.length > 300_000) return   // 大文件不写草稿，避免重复整份落盘
  if (!d || !d.editable || !d.dirty || !d.path) return
  invoke('drafts.put', { path: d.path, name: d.name, text: d.text }).catch(() => {})
}, 1500)

let bigSaveTimer: any = null

const scheduleContentUpdate = debounce((explicit?: Doc) => {
  const doc = explicit ?? S.activeDoc()
  if (!doc) return
  if (S.state.settings.autoSave) {
    if (doc.path.startsWith('ssh://')) remoteSaveQueue(doc)
    else if (doc.text.length > 300_000) {
      // 大文件延迟写盘，避免每次停顿都序列化整份内容
      clearTimeout(bigSaveTimer)
      bigSaveTimer = setTimeout(() => S.saveDoc(doc).catch(() => {}), 1500)
    } else S.saveDoc(doc).catch(() => {})
  }
  updatePreview()
  renderStatus()
}, 280)

const scheduleCheck = debounce((explicit?: Doc) => {
  const doc = explicit ?? S.activeDoc()
  if (doc) runCheck(doc)
}, 1200)

async function runCheck(doc: Doc): Promise<void> {
  if (!doc.editable) return
  if (doc.ext === 'json') {
    const err = checkJSON(doc.text)
    applyIssues(doc, err ? [{ line: err.line, message: `${err.message}（第 ${err.line} 行第 ${err.col} 列）`, severity: 'error' }] : [])
    return
  }
  if (!['sh', 'bash', 'zsh', 'py', 'js', 'mjs', 'cjs'].includes(doc.ext)) return
  try {
    const res = await invoke<{ line: number; message: string; severity: string }[]>('fs.check', {
      path: doc.path,
      text: doc.text
    })
    applyIssues(doc, (res ?? []).map((r) => ({ line: r.line, message: r.message, severity: r.severity ?? 'error' })))
  } catch {}
}

function applyIssues(doc: Doc, issues: S.Issue[]): void {
  doc.issues = issues
  doc.checked = true
  if (S.state.activeId === doc.id) editor.setIssues(doc.path, issues)
  S.emit('docs')
}

function renderStatus(): void {
  const bar = ui.statusbar
  if (!bar) return
  clear(bar)
  const doc = S.activeDoc()
  const left = el('div', { class: 'chip' })
  if (doc) {
    const root = S.rootOf(doc.path)
    const rel = !doc.path ? '未命名（未保存）' : root ? doc.path.slice(root.length + 1) : doc.path
    left.append(el('span', {}, rel))
    left.append(el('span', { class: 'dim' }, `·  ${humanSize(doc.size)}`))
    if (doc.path.startsWith('ssh://')) {
      const tag = el('span', { class: 'err-chip' }, '·  远端')
      tag.style.color = 'var(--accent)'
      left.append(tag)
    }
    if (doc.truncated) {
      const tag = el('span', { class: 'err-chip' }, `·  已截断：共 ${humanSize(doc.size)}，只读显示前 2 MB`)
      tag.style.color = 'var(--warn, #D9A441)'
      left.append(tag)
    }
    if (doc.issues.length) {
      left.append(el('span', { class: 'err-chip' }, `·  ${doc.issues.length} 个语法问题`))
    }
  } else if (S.state.roots.length) {
    left.append(el('span', {}, `${S.state.roots.length} 个工作区`))
  } else {
    left.append(el('span', {}, '未打开工作区'))
  }
  bar.append(left, el('div', { class: 'spacer' }))

  // 错误计数：点开能回查历史（toast 一闪而过，事后没法查）
  const errs = getErrors()
  if (errs.length) {
    const errBtn = el('button', {
      class: 'err-count',
      title: `${errs.length} 条错误记录，点开查看`
    })
    errBtn.append(icon('alert'), el('span', {}, String(errs.length)))
    errBtn.addEventListener('click', () => errorPanel(errBtn))
    bar.append(errBtn)
  }

  if (doc) {
    if (doc.editable) {
      bar.append(
        chip(`行 ${cursor.line} : 列 ${cursor.col}`),
        chip(`共 ${cursor.lines} 行`),
        cursor.selChars > 0 ? chip(`已选 ${cursor.selChars} 字符 / ${cursor.selLines} 行`) : el('span'),
        chip(`${doc.text.length.toLocaleString()} 字符`)
      )
    }
    bar.append(
      chip(doc.ext ? doc.ext.toUpperCase() : 'TXT'),
      chip(doc.encrypted ? '🔒 已加密' : 'UTF-8')
    )
  }
}

function chip(text: string): HTMLElement {
  return el('div', { class: 'chip' }, text)
}

function renderTitle(): void {
  const doc = S.activeDoc()
  const rootName = S.state.roots.length ? basename(S.state.roots[0]) : ''
  clear(ui.title)
  if (!rootName && !doc) ui.title.append(el('span', {}, 'onestation2'))
  if (rootName) {
    ui.title.append(el('span', {}, rootName))
    if (S.state.roots.length > 1) ui.title.append(el('span', { class: 'dim' }, ` +${S.state.roots.length - 1}`))
  }
  if (doc) {
    if (rootName) ui.title.append(el('span', { class: 'dim' }, '  ›  '))
    ui.title.append(el('span', { class: 'dim' }, doc.name))
  }
  document.title = doc ? `${doc.name} — onestation2` : 'onestation2'
  invoke('ui.setTitle', { title: doc ? `${doc.name} — onestation2` : 'onestation2' }).catch(() => {})
}

function updateTreeActive(): void {
  for (const r of Array.from(sidebar.root.querySelectorAll('.tree-row.active'))) r.classList.remove('active')
  if (S.state.activeId) {
    const row = sidebar.root.querySelector(`.tree-row[data-path="${CSS.escape(S.state.activeId)}"]`)
    row?.classList.add('active')
  }
}

/* ============================================================
   workspace
   ============================================================ */

async function openFolder(): Promise<void> {
  try {
    const path = await invoke<string | null>('ui.openFolder')
    if (path) await openWorkspace(path)
  } catch (err: any) {
    toast(err.message)
  }
}

async function openWorkspace(path: string): Promise<void> {
  await allowRoot(path)
  if (!S.state.roots.includes(path)) {
    const exists = await invoke('fs.exists', { path }).catch(() => false)
    if (!exists) { toast('目录不存在'); return }
    S.state.roots.push(path)
    S.state.expanded.add(path)
    S.state.settings.roots = S.state.roots.slice()
    S.state.settings.recent = [path, ...S.state.settings.recent.filter((p) => p !== path)].slice(0, 8)
    S.saveSettings()
    // 新加的本地目录要在「本地」tab 里才看得见
    sidebar.showTab('local')
  }
  const vault = await invoke<{ isVault: boolean; unlocked: boolean }>('vault.status', { path }).catch(() => ({ isVault: false, unlocked: true }))
  if (vault.isVault) {
    S.state.vaults.set(path, vault.unlocked)
    if (!vault.unlocked) {
      lockedRoot = path
      showLockScreen(path)
    }
  }
  await invoke('fs.watch', { root: path }).catch(() => {})
  fileIndex = []
  S.emit('root')
  S.emit('active')
  renderTitle()
}

async function removeRoot(root: string): Promise<void> {
  for (const d of S.state.docs.slice()) {
    if (d.path === root || d.path.startsWith(root + '/')) await S.closeDoc(d.id)
  }
  invoke('fs.unwatch', { root }).catch(() => {})
  S.state.roots = S.state.roots.filter((r) => r !== root)
  S.state.settings.roots = S.state.roots.slice()
  S.saveSettings()
  if (lockedRoot === root) lockedRoot = null
  S.emit('root')
  S.emit('active')
  toast(`已移除 ${basename(root)}`)
}

function showLockScreen(path: string): void {
  const host = ui.lockHost
  clear(host)
  const ic = el('div', { class: 'lock-ic' })
  ic.append(icon('lock'))
  host.append(ic)
  host.append(el('h2', {}, `${basename(path)} 已加密`))
  host.append(el('p', {}, '输入密码以解锁此文件夹'))
  const btn = el('button', { class: 'primary' }, '解锁')
  btn.addEventListener('click', async () => {
    const ok = await unlockVault(path)
    if (ok) {
      lockedRoot = null
      S.emit('active')
      S.emit('root')
    }
  })
  host.append(btn)
  host.style.display = 'flex'
}

async function unlockVault(path: string): Promise<boolean> {
  const pw = await prompt({ title: '解锁文件夹', label: basename(path), password: true, placeholder: '输入密码', confirmText: '解锁' })
  if (pw === null) return false
  try {
    await invoke('vault.unlock', { path, password: pw })
    S.state.vaults.set(path, true)
    S.state.expanded.add(path)
    toast('已解锁')
    await sidebar.refresh()
    return true
  } catch (err: any) {
    toast(err.message || '解锁失败')
    return false
  }
}

/* ============================================================
   keyboard
   ============================================================ */

function cycleTab(dir: number): void {
  const docs = S.state.docs
  if (docs.length < 2) return
  const idx = docs.findIndex((d) => d.id === S.state.activeId)
  const next = idx < 0
    ? (dir > 0 ? 0 : docs.length - 1)
    : (idx + dir + docs.length) % docs.length
  S.setActive(docs[next].id)
}

function installKeys(): void {
  window.addEventListener('keydown', (ev) => {
    // Ctrl+Tab / Ctrl+Shift+Tab：在当前标签里循环
    if (ev.ctrlKey && !ev.metaKey && (ev.key === 'Tab' || ev.code === 'Tab')) {
      ev.preventDefault()
      ev.stopPropagation()
      cycleTab(ev.shiftKey ? -1 : 1)
      return
    }
    if (!primary(ev)) return
    const k = ev.key.toLowerCase()
    const stop = () => { ev.preventDefault(); ev.stopPropagation() }

    if (ev.key === '\\' || k === '\\') {
      stop()
      toggleSplitForActive()
      return
    }
    if (k === 's') {
      stop()
      editor.flush()
      const d = S.activeDoc()
      if (!d) return
      if (ev.shiftKey || !d.path) saveAsDoc(d).then((ok) => { if (ok) runCheck(d) })
      else S.saveDoc(d).then(() => { toast('已保存'); runCheck(d) }).catch((e) => toast(e.message))
    }
    else if (k === 'o') { stop(); openFolder() }
    else if (k === 'p') { stop(); quickOpen() }
    else if (k === 'k') { stop(); commandPalette() }
    else if (k === 'f' && ev.shiftKey) { stop(); globalSearch() }
    else if (k === 'f') {
      stop()
      const d = S.activeDoc()
      if (d?.kind === 'terminal') {
        terminals.get(d.id)?.showSearch()
        return
      }
      if (d?.editable) {
        if (d.view === 'preview' && (d.kind === 'md' || d.kind === 'csv' || d.kind === 'json')) {
          previewSearch.open(ui.previewHost)
          return
        }
        if (d.view === 'preview') S.setView(d, 'split')
        setTimeout(() => editor.openSearch(), 30)
      } else {
        globalSearch()
      }
    }
    else if (k === 'a' && ev.shiftKey) { stop(); aiPanel.toggle() }
    else if (k === ',') { stop(); openSettings() }
    else if (k === 'e') { stop(); cycleView() }
    else if (k === 't' && ev.shiftKey) {
      stop()
      openTerminal({ id: 'local', name: '终端', kind: 'local' })
    }
    else if (k === 'b' && ev.shiftKey) {
      stop()
      if (S.activeDoc()?.kind === 'browser') closeBrowser()
      else openBrowser()
    }
    else if (k === 's' && ev.shiftKey) {
      stop()
      void openCosmos()
    }
    else if (k === '\\') {
      stop()
      if (S.activeDoc()?.kind !== 'browser') openBrowser()
      else browser.toggleLayout()
    }
    else if (k === 'b') { stop(); toggleSidebar() }
    else if (k === 'w') { stop(); if (S.state.activeId) void closeTab(S.state.activeId) }
    else if (k === 'n') { stop(); newUntitled() }
    else if (k === '=' || k === '+') { stop(); zoom(1) }
    else if (k === '-') { stop(); zoom(-1) }
    else if (k === '0') { stop(); zoom(0) }
    else if (k === 'r') { stop(); if (S.state.roots.length) { sidebar.invalidate(); sidebar.refresh() } }
  }, true)
}

function zoom(dir: number): void {
  const s = S.state.settings
  // 终端在前台时调终端字号，其余调编辑器字号（两套配置互相独立）
  if (S.activeDoc()?.kind === 'terminal') {
    s.termFontSize = dir === 0 ? 13 : Math.min(22, Math.max(9, (s.termFontSize || 13) + dir))
    S.saveSettings()
    applyTerminalFont()
    toast(`终端字号 ${s.termFontSize}px`, 900)
    return
  }
  s.fontSize = dir === 0 ? 13 : Math.min(24, Math.max(9, s.fontSize + dir))
  document.documentElement.style.setProperty('--editor-font-size', `${s.fontSize}px`)
  ui.editorHost.style.setProperty('--editor-font-size', `${s.fontSize}px`)
  applyUiType(s)
  S.saveSettings()
  toast(`字号 ${s.fontSize}px`, 900)
}

function toggleSidebar(): void {
  const s = S.state.settings
  s.sidebarVisible = !s.sidebarVisible
  sidebar.root.classList.toggle('collapsed', !s.sidebarVisible)
  ui.sideBtn.classList.toggle('active', s.sidebarVisible)
  S.saveSettings()
}

function cycleView(): void {
  const doc = S.activeDoc()
  if (!doc || !doc.editable) return
  S.cycleView(doc)
  if (doc.view !== 'preview') setTimeout(() => editor.focus(), 30)
}

/* ============================================================
   commands & settings
   ============================================================ */

function commandPalette(): void {
  const items: PaletteItem[] = [
    { id: 'open-folder', label: '添加文件夹…', icon: 'folder-plus', sub: '⌘O', run: openFolder },
    { id: 'quick-open', label: '快速打开文件…', icon: 'search', sub: '⌘P', run: quickOpen },
    { id: 'search', label: '在文件夹中搜索…', icon: 'search', sub: '⇧⌘F', run: globalSearch },
    { id: 'new-file', label: '新建文件', icon: 'file-plus', sub: '⌘N', run: () => newFile(S.state.roots[0] ?? '') },
    { id: 'new-folder', label: '新建文件夹', icon: 'folder-plus', run: () => newFolder(S.state.roots[0] ?? '') },
    { id: 'save', label: '保存文件', icon: 'check', sub: '⌘S', run: () => { const d = S.activeDoc(); if (d) (d.path ? S.saveDoc(d) : saveAsDoc(d)) } },
    { id: 'history', label: '历史版本…', icon: 'refresh', run: showHistory },
    { id: 'save-as', label: '另存为…', icon: 'check', sub: '⇧⌘S', run: () => { const d = S.activeDoc(); if (d) saveAsDoc(d) } },
    { id: 'new-untitled', label: '新建临时文件', icon: 'file-plus', run: newUntitled },
    { id: 'theme', label: '切换主题…', icon: 'contrast', run: themePalette },
    { id: 'settings', label: '设置…', icon: 'settings', sub: '⌘,', run: openSettings },
    { id: 'shortcuts', label: '快捷键一览…', icon: 'command', run: openShortcuts },
    { id: 'newterm', label: '新建本地终端', icon: 'terminal', sub: '⌘⇧T',
      run: () => openTerminal({ id: 'local', name: '终端', kind: 'local' }) },
    { id: 'school', label: '连接 SSH 会话…', icon: 'external', run: () => openTerminalMenuAtCenter() },
    { id: 'quick-commands', label: '快速命令…', icon: 'command', run: openQuickCommandManager },
    { id: 'browse', label: '磁盘：打开 / 关闭', icon: 'disk', sub: '⌘⇧B',
      run: () => { if (S.activeDoc()?.kind === 'browser') closeBrowser(); else openBrowser() } },
    { id: 'cycle-view', label: '切换 编辑 / 对比 / 预览', icon: 'split', sub: '⌘E', run: cycleView },
    { id: 'toggle-sidebar', label: '显示 / 隐藏侧边栏', icon: 'sidebar', sub: '⌘B', run: toggleSidebar },
    { id: 'check', label: '检查当前文件语法', icon: 'check', run: () => { const d = S.activeDoc(); if (d) runCheck(d).then(() => toast(d.issues.length ? `发现 ${d.issues.length} 个问题` : '未发现语法问题')) } },
    { id: 'reveal', label: '在 Finder 中显示当前文件', icon: 'external', run: () => { const d = S.activeDoc(); if (d && d.path && !d.path.startsWith('ssh://')) invoke('ui.reveal', { path: d.path }) } },
    { id: 'encrypt', label: '加密当前文件夹…', icon: 'lock', run: () => S.state.roots[0] && encryptFolder(S.state.roots[0]) },
    { id: 'close-tab', label: '关闭当前标签页', icon: 'close', sub: '⌘W', run: () => S.state.activeId && S.closeDoc(S.state.activeId) },
    { id: 'soft-reload', label: '释放内存（重新加载界面）', icon: 'refresh', run: () => softReload() },
    { id: 'zoom-in', label: '放大字号', icon: 'plus', sub: '⌘+', run: () => zoom(1) },
    { id: 'zoom-out', label: '缩小字号', icon: 'minus', sub: '⌘-', run: () => zoom(-1) }
  ]
  openPalette({ placeholder: '输入命令…', items, emptyText: '没有匹配的命令' })
}


async function quickOpen(): Promise<void> {
  if (!S.state.roots.length) { openFolder(); return }
  if (!fileIndex.length) {
    const all: { path: string; name: string; ext: string }[] = []
    for (const root of S.state.roots) {
      const list = await invoke<{ path: string; name: string; ext: string }[]>('fs.index', { path: root }).catch(() => [])
      all.push(...list)
    }
    fileIndex = all
  }
  const items: PaletteItem[] = fileIndex.map((f) => {
    const root = S.rootOf(f.path) ?? ''
    return {
      id: f.path,
      label: f.name,
      sub: f.path.slice(root.length + 1),
      icon: 'file',
      run: () => openFile(f.path, f.name)
    }
  })
  openPalette({ placeholder: '跳转到文件…', items, emptyText: '没有找到文件' })
}

function remoteTargetForProfile(p: TermProfile) {
  return {
    host: p.host,
    port: p.port ?? 22,
    user: p.user ?? 'root',
    secretId: p.hasPassword ? p.id : undefined,
    mockLocal: p.host === 'mock'
  }
}

async function openRemoteSearchHit(hit: any): Promise<void> {
  const profile: TermProfile | undefined = hit.profile
  if (!profile) { toast('找不到对应的远程会话'); return }
  const cacheRoot = homeDir || '/tmp'
  const safeId = String(profile.id).replace(/[^a-zA-Z0-9_-]/g, '_')
  const local = `${cacheRoot}/Library/Caches/SuperWorkStation/remote/${safeId}${hit.abs}`
  try {
    await invoke('fs.mkdir', { path: dirname(local) }).catch(() => {})
    const res = await downloadWithProgress(
      remoteTargetForProfile(profile) as unknown as Record<string, any>, hit.abs, local, hit.name
    )
    if (res?.error) throw new Error(String(res.error))
    remoteBacking.set(local, { profile, remote: hit.abs })
    await openFile(local, hit.name)
  } catch (e: any) {
    toast(`远端文件打开失败：${String(e?.message ?? e).slice(0, 120)}`, 4000)
  }
}

interface SearchScope {
  kind: 'local' | 'remote'
  path: string
  label: string
  /** 远端作用域需要连接信息 */
  profile?: TermProfile
}

/** 目录右键「搜索此目录」：把搜索限制在一个目录里（本地 / 远端都支持） */
function searchInDir(path: string): void {
  if (path.startsWith('ssh://')) {
    const id = path.slice('ssh://'.length).split('/')[0]
    // 子树也允许：用 root 的路径前缀匹配，拿不到 id 时兜底
    const rr = (S.state.remoteRoots ?? []).find((r) => r.id === id)
      ?? (S.state.remoteRoots ?? []).find((r) => path === remoteRootPath(r) || path.startsWith(remoteRootPath(r) + '/'))
    if (!rr) { toast('这个远端目录没有可用的连接信息'); return }
    globalSearch({
      kind: 'remote',
      path,
      label: basename(path),
      profile: {
        // id 必须是 remote.register 时用的 root id；密码会话 id 只放在 hasPassword 的 secretId 里
        id: rr.id, name: rr.name, kind: 'ssh',
        host: rr.host, port: rr.port, user: rr.user, hasPassword: !!rr.secretId
      }
    })
    return
  }
  globalSearch({ kind: 'local', path, label: basename(path) })
}

function globalSearch(scope?: SearchScope): void {
  if (!scope && !S.state.roots.length && !(S.state.remoteRoots ?? []).length) { openFolder(); return }
  const where = scope ? `在「${scope.label}」中` : ''
  const input = el('input', { type: 'text', placeholder: scope ? `在「${scope.label}」中搜索…` : '搜索文件名与内容…', spellcheck: 'false' })
  const list = el('div', { class: 'list' })
  const stat = el('div', { class: 'empty-row' }, `输入关键词开始${where}搜索`)

  const flags = { caseSensitive: false, wholeWord: false }
  const btnCase = el('button', { class: 'opt-btn', title: '区分大小写' }, 'Aa')
  const btnWord = el('button', { class: 'opt-btn', title: '全词匹配' }, '全词')
  const optBar = el('div', { class: 'search-opts' }, el('span', { class: 'opt-label' }, '匹配：'), btnCase, btnWord)

  const panel = el('div', { class: 'palette' }, input, optBar, list)
  const scrim = el('div', { class: 'scrim', style: { alignItems: 'flex-start' } }, panel)
  document.body.append(scrim)

  let hits: any[] = []
  let sel = 0
  let searchToken = 0

  const openHit = (hit: any) => {
    close()
    if (hit.remote) { void openRemoteSearchHit(hit); return }
    openFile(hit.path, hit.name).then(() => {
      if (hit.kind === 'content' && hit.line > 1) editor.scrollToLine(hit.line)
    })
  }

  const render = () => {
    clear(list)
    if (!hits.length) { list.append(stat); return }
    hits.forEach((hit, i) => {
      const row = el('div', { class: 'search-hit' + (i === sel ? ' sel' : '') })
      const top = el('div', { class: 'top' })
      const ic = el('div', { class: 'ic' })
      ic.append(icon(hit.remote ? 'external' : hit.kind === 'name' ? 'file' : 'search'))
      const root = S.rootOf(hit.path) ?? ''
      top.append(ic, el('span', {}, hit.name))
      if (hit.kind === 'name') top.append(el('span', { class: 'ln' }, hit.remote ? '远程 · 文件名' : '文件名'))
      else top.append(el('span', { class: 'ln' }, `:${hit.line}`))
      const dir = hit.remote ? dirname(hit.rel || '') : hit.path.slice(root.length + 1).replace(/\/[^/]+$/, '')
      const pathText = hit.remote
        ? `${hit.rootName}${dir && dir !== '.' ? ' / ' + dir : ''}`
        : dir
      top.append(el('span', { class: 'pth', style: { marginLeft: 'auto', color: 'var(--fg-3)', fontSize: '10.5px' } }, pathText))
      const pv = el('div', { class: 'pv' })
      if (hit.kind === 'name') {
        pv.textContent = hit.remote ? (hit.rel || hit.name) : hit.path.split('/').slice(-2, -1)[0] || ''
      } else {
        const q = input.value
        const hay = flags.caseSensitive ? hit.preview : hit.preview.toLowerCase()
        const needle = flags.caseSensitive ? q : q.toLowerCase()
        const idx = hay.indexOf(needle)
        if (idx >= 0 && q) {
          pv.append(el('span', {}, hit.preview.slice(0, idx)),
            el('mark', {}, hit.preview.slice(idx, idx + q.length)),
            el('span', {}, hit.preview.slice(idx + q.length)))
        } else {
          pv.textContent = hit.preview
        }
      }
      row.append(top, pv)
      row.addEventListener('mousemove', () => { sel = i; render() })
      row.addEventListener('click', () => openHit(hit))
      list.append(row)
    })
    list.children[sel]?.scrollIntoView({ block: 'nearest' })
  }

  type RemoteTarget = { profile: TermProfile; root: string; label: string }
  const remoteTargets = (): RemoteTarget[] => {
    const targets = new Map<string, RemoteTarget>()
    const add = (profile: TermProfile, root: string, label: string) => {
      if (!root) return
      const key = `${profile.host}:${profile.port ?? 22}:${profile.user ?? 'root'}:${root}`
      if (!targets.has(key)) targets.set(key, { profile, root, label })
    }
    if (scope) {
      if (scope.kind === 'remote' && scope.profile) add(scope.profile, scope.path, scope.label)
      return Array.from(targets.values())
    }
    for (const rr of S.state.remoteRoots ?? []) {
      add({
        id: rr.id, name: rr.name, kind: 'ssh',
        host: rr.host, port: rr.port, user: rr.user,
        hasPassword: !!rr.secretId
      }, rr.path, rr.name)
    }
    // 已打开的远端文件面板（例如“浏览远端文件”）也纳入
    for (const panel of ctx.remotePanels.values()) {
      const p = panel.profile as TermProfile | undefined
      if (p) add(p, panel.path || '.', p.name)
    }
    return Array.from(targets.values())
  }

  const collectRemoteNames = async (q: string): Promise<any[]> => {
    type Target = RemoteTarget
    const targets = new Map<string, Target>()
    const add = (profile: TermProfile, root: string, label: string) => {
      if (!root) return
      const key = `${profile.host}:${profile.port ?? 22}:${profile.user ?? 'root'}:${root}`
      if (!targets.has(key)) targets.set(key, { profile, root, label })
    }
    if (scope) {
      for (const t of remoteTargets()) add(t.profile, t.root, t.label)
      if (!targets.size) return []
      const groups = await Promise.all(Array.from(targets.values()).map(async (t) => {
        // 传给远端的是普通绝对路径（去掉 ssh://<id> 前缀），否则 cd 会失败
        const absRoot = t.root.replace(/^ssh:\/\/[^/]+/, '') || '/'
        const res = await invoke<any>('remote.search', {
          ...remoteTargetForProfile(t.profile), path: absRoot, query: q, limit: 60,
          caseSensitive: flags.caseSensitive
        }).catch(() => null)
        return (res?.hits ?? []).map((h: any) => {
          const base = absRoot === '.' ? '.' : absRoot.replace(/\/+$/, '')
          const abs = base === '' ? `/${h.rel}` : `${base}/${h.rel}`
          return {
            kind: 'name', remote: true, profile: t.profile, rootName: t.label,
            path: `ssh://${t.profile.id}${abs}`,
            abs, rel: h.rel, name: h.name, line: 0, preview: ''
          }
        })
      }))
      return groups.flat()
    }
    for (const rr of S.state.remoteRoots ?? []) {
      add({
        id: rr.id, name: rr.name, kind: 'ssh',
        host: rr.host, port: rr.port, user: rr.user,
        hasPassword: !!rr.secretId
      }, rr.path, rr.name)
    }
    // 已打开的远端文件面板（例如 101 的“浏览远端文件”）也纳入文件名搜索
    for (const panel of ctx.remotePanels.values()) {
      const p = panel.profile as TermProfile | undefined
      if (p) add(p, panel.path || '.', p.name)
    }
    if (!targets.size) return []
    const groups = await Promise.all(Array.from(targets.values()).map(async (t) => {
      const res = await invoke<any>('remote.search', {
        ...remoteTargetForProfile(t.profile), path: t.root, query: q, limit: 60,
        caseSensitive: flags.caseSensitive
      }).catch(() => null)
      return (res?.hits ?? []).map((h: any) => {
        const base = t.root === '.' ? '.' : t.root.replace(/\/+$/, '')
        const abs = base === '' ? `/${h.rel}` : `${base}/${h.rel}`
        return {
          kind: 'name', remote: true, profile: t.profile, rootName: t.label,
          path: `ssh://${t.profile.id}${abs}`,
          abs, rel: h.rel, name: h.name, line: 0, preview: ''
        }
      })
    }))
    return groups.flat()
  }

  /** 远端内容搜索：走原生 grep -rn，每文件最多 3 条 */
  const collectRemoteContent = async (q: string): Promise<any[]> => {
    const targets = remoteTargets()
    if (!targets.length) return []
    const groups = await Promise.all(targets.map(async (t) => {
      const absRoot = t.root.replace(/^ssh:\/\/[^/]+/, '').replace(/\/+$/, '') || '/'
      const res = await invoke<any>('remote.grep', {
        ...remoteTargetForProfile(t.profile), path: absRoot, query: q, limit: 60, caseSensitive: flags.caseSensitive
      }).catch(() => null)
      return (res?.hits ?? []).map((h: any) => {
        const rel = String(h.rel || '')
        const abs = rel ? `${absRoot}/${rel}`.replace(/\/\//g, '/') : absRoot
        return {
          kind: 'content', remote: true, profile: t.profile, rootName: t.label,
          path: `ssh://${t.profile.id}${abs}`, abs, rel,
          name: rel.split('/').pop() || rel, line: Number(h.line) || 0,
          preview: String(h.text || '').trim().slice(0, 180)
        }
      })
    }))
    return groups.flat()
  }

  const collect = async (namesOnly: boolean, budget: number) => {
    const q = input.value.trim()
    const all: any[] = []
    const roots = scope ? (scope.kind === 'local' ? [scope.path] : []) : S.state.roots
    // 多个根目录并行搜，别串行把时间叠加起来
    const groups = await Promise.all(roots.map((root) => invoke<any[]>('fs.search', {
      root, query: q, limit: namesOnly ? 60 : 200,
      caseSensitive: flags.caseSensitive, wholeWord: flags.wholeWord,
      namesOnly, budget
    }).catch(() => [])))
    for (const res of groups) all.push(...res)
    return all
  }

  const run = debounce(async () => {
    const q = input.value.trim()
    if (q.length < 1) { hits = []; stat.textContent = '输入关键词开始搜索'; render(); return }
    const token = ++searchToken
    stat.textContent = '搜索中…'

    // 先出本地结果，远端（文件名 + 内容）后台并行，回来再合并——远端再慢也不挡本地
    const remoteNamesPromise = collectRemoteNames(q)
    const remoteContentPromise = collectRemoteContent(q)
    const localNames = (await collect(true, 3)).filter((h) => h.kind === 'name')
    if (token !== searchToken) return
    hits = localNames
    stat.textContent = localNames.length ? `文件名匹配 ${localNames.length} 条，正在搜索内容…` : '搜索中…'
    render()

    const all = await collect(false, 3)
    if (token !== searchToken) return
    const mergeNow = (extra: any[], note: string) => {
      const merged: any[] = []
      const seen = new Set<string>()
      for (const h of [...localNames, ...all, ...extra]) {
        const key = h.path + '|' + h.line
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(h)
      }
      merged.sort((a, b) => (a.kind === 'name' ? -1 : b.kind === 'name' ? 1 : 0))
      hits = merged.slice(0, 400)
      sel = 0
      stat.textContent = hits.length
        ? `共 ${hits.length} 条${note}`
        : `没有找到「${q}」`
      render()
    }
    mergeNow([], '')
    const settle = (p: Promise<any[]>, ms: number) => Promise.race([
      p, new Promise<any[]>((resolve) => setTimeout(() => resolve([]), ms))
    ])
    const [remoteHits, remoteContent] = await Promise.all([
      settle(remoteNamesPromise, 12000),
      settle(remoteContentPromise, 12000)
    ])
    if (token !== searchToken) return
    mergeNow([...remoteHits, ...remoteContent], remoteHits.length || remoteContent.length
      ? `（含远程 ${remoteHits.length + remoteContent.length}）` : '')
  }, 240)

  const close = () => {
    scrim.remove()
    document.removeEventListener('keydown', onKey, true)
  }
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') { ev.preventDefault(); close() }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); sel = Math.min(sel + 1, hits.length - 1); render() }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); sel = Math.max(sel - 1, 0); render() }
    else if (ev.key === 'Enter') { ev.preventDefault(); if (hits[sel]) openHit(hits[sel]) }
  }
  input.addEventListener('input', run)
  document.addEventListener('keydown', onKey, true)
  scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim) close() })
  render()
  setTimeout(() => input.focus(), 20)
}

/* ============================================================
   file operations
   ============================================================ */

const ARCHIVE_RE = /\.(zip|tar|tar\.gz|tgz|tbz2|bz2|xz|zst)$/i

async function showHistory(): Promise<void> {
  const d = S.activeDoc()
  if (!d || !d.path) { toast('先打开一个已保存的文件'); return }
  let list: { id: string; ts: number; size: number }[] = []
  try { list = await invoke('history.list', { path: d.path }) } catch {}
  if (!list.length) { toast('这个文件还没有历史版本'); return }
  openPalette({
    placeholder: '选择历史版本…',
    items: list.map((v) => ({
      id: v.id,
      label: new Date(v.ts * 1000).toLocaleString(),
      sub: `${Math.max(1, Math.round(v.size / 1024))} KB`,
      icon: 'refresh',
      run: async () => {
        const text = await invoke<string | null>('history.read', { path: d.path, id: v.id })
        if (typeof text !== 'string') { toast('无法读取该版本'); return }
        const tmp = S.createUntitled(1)
        tmp.name = `${d.name} @ ${new Date(v.ts * 1000).toLocaleString()}`
        tmp.text = text
        tmp.saved = ''
        tmp.dirty = true
        editor.setDoc(tmp)
        S.emit('docs')
        toast('历史版本已打开为临时文件，可另存为新文件')
      }
    }))
  })
}

async function offerDraftRecovery(): Promise<void> {
  let list: { path: string; name: string; at: number; preview: string }[] = []
  try { list = await invoke('drafts.list') } catch { return }
  if (!list?.length) return
  invoke('app.log', { line: `DRAFTS prompt count=${list.length}` }).catch(() => {})
  const names = list.slice(0, 8).map((d) => `· ${d.name || d.path}`).join('\n')
  const ok = await confirmDialog('发现未保存的草稿', `上次可能没有正常退出，以下内容尚未保存：\n\n${names}\n\n是否恢复？`)
  if (!ok) {
    for (const d of list) await invoke('drafts.drop', { path: d.path }).catch(() => {})
    return
  }
  let restored = 0
  for (const d of list) {
    try {
      const doc = await S.openPath(d.path, { activate: false })
      const text = await invoke<string | null>('drafts.read', { path: d.path })
      if (typeof text === 'string') {
        doc.text = text
        doc.dirty = text !== doc.saved
        editor.forget(doc.id)
        restored++
      }
    } catch {}
  }
  S.emit('docs')
  S.emit('active')
  if (restored) toast(`已恢复 ${restored} 个草稿`)
}

const contextCache = new Map<string, string>()

async function docContextText(doc: Doc): Promise<string> {
  if (doc.text) return doc.text
  const cached = contextCache.get(doc.path)
  if (cached !== undefined) return cached
  if (!doc.path) return ''
  try {
    const res = await invoke<{ text: string }>('fs.textOf', { path: doc.path })
    const text = res?.text ?? ''
    contextCache.set(doc.path, text)
    return text
  } catch {
    return ''
  }
}

/** 让 webview 能读取这个目录（html 预览需要引用同目录资源）。
 *  必须等它真的生效再渲染，否则 iframe 可能先发请求被 403，页面就白屏且不会重试。 */
function allowRoot(path: string): Promise<void> {
  if (!path) return Promise.resolve()
  return invoke('app.allowRoot', { path }).then(() => {}).catch(() => {})
}

async function saveAsDoc(doc: Doc): Promise<boolean> {
  const suggested = doc.path ? doc.name : '未命名.md'
  const path = await invoke<string | null>('ui.savePanel', { name: suggested })
  if (!path) return false
  await allowRoot(dirname(path))
  try {
    await invoke('fs.write', { path, text: doc.text })
  } catch (err: any) {
    toast(err.message || '保存失败')
    return false
  }
  const oldId = doc.id
  editor.forget(oldId)
  doc.path = path
  doc.id = path
  doc.name = basename(path)
  doc.ext = extname(path)
  doc.kind = detectKind(doc.ext)
  doc.editable = isEditable(doc.kind)
  doc.saved = doc.text
  doc.dirty = false
  doc.size = doc.text.length
  if (S.state.activeId === oldId) S.state.activeId = path
  sidebar.invalidate(dirname(path))
  await sidebar.refresh()
  S.emit('docs')
  S.emit('active')
  toast('已保存')
  return true
}

function newUntitled(): void {
  const n = S.state.docs.filter((d) => !d.path).length + 1
  S.createUntitled(n)
  setTimeout(() => editor.focus(), 30)
}

const BIG_FILE_WARN = 10 * 1024 * 1024

/** 10MB 以上的文件先问一句：大 JSON/YAML 双击打开会把整份内容读进内存，
 *  远端还要跨网络拉一遍，卡起来很难解释。 */
async function confirmLargeFile(path: string): Promise<boolean> {
  if (S.state.docs.some((d) => d.path === path)) return true
  let size = 0
  try {
    const st = await invoke<{ size: number }>('fs.stat', { path })
    size = Number(st?.size ?? 0)
  } catch { return true }
  if (!size || size < BIG_FILE_WARN) return true
  const mb = (size / 1024 / 1024).toFixed(1)
  const remote = path.startsWith('ssh://')
  return confirmDialog(
    '文件较大，仍然打开？',
    `${basename(path)} 有 ${mb} MB${remote ? '（远端，打开需要跨网络拉取）' : ''}。\n\n` +
    '打开后整份内容会读进内存，语法高亮与搜索都会明显变慢，严重时会卡住界面。\n' +
    '建议先在终端里用 head / jq / yq 看结构，再决定要不要整体打开。'
  )
}

async function openFile(path: string, name?: string, retry = true): Promise<void> {
  if (path && !path.startsWith('ssh://')) await allowRoot(dirname(path))
  const display = name ?? basename(path)
  if (ARCHIVE_RE.test(display)) { await offerExtract(path); return }
  if (!(await confirmLargeFile(path))) return
  try {
    const doc = await S.openPath(path, { name })
    if (doc.truncated) {
      toast(`文件较大（${humanSize(doc.size)}），已只读显示前 2 MB`, 5000)
    } else if (doc.editable) setTimeout(() => editor.focus(), 30)
  } catch (err: any) {
    const msg = String(err?.message ?? '')
    if (retry && msg.includes('已加密')) {
      const root = await invoke<string | null>('vault.findRoot', { path }).catch(() => null)
      if (root) {
        if (await unlockVault(root)) return openFile(path, name, false)
      } else if (path.endsWith('.bnenc')) {
        const pw = await prompt({ title: '解锁文件', label: basename(path), password: true, confirmText: '解锁' })
        if (pw !== null) {
          try {
            await invoke('vault.unlockFile', { path, password: pw })
            return openFile(path, name, false)
          } catch (e: any) {
            toast(e.message || '密码错误')
            return
          }
        }
      }
    }
    toast(msg || '无法打开文件')
  }
}

async function offerExtract(path: string): Promise<void> {
  const base = basename(path).replace(ARCHIVE_RE, '')
  const ok = await confirmDialog('解压压缩包？', `将把「${basename(path)}」解压到同目录下的「${base}」文件夹。`)
  if (!ok) return
  try {
    const res = await invoke<{ dir: string }>('fs.unzip', { path })
    sidebar.invalidate(dirname(path))
    await sidebar.refresh()
    toast(`已解压到 ${basename(res.dir)}`)
  } catch (err: any) {
    toast(err.message || '解压失败')
  }
}

async function newFile(dir: string): Promise<void> {
  if (!dir) { await openFolder(); return }
  const name = await prompt({ title: '新建文件', label: '文件名', placeholder: 'untitled.md', value: 'untitled.md' })
  if (!name) return
  const path = joinPath(dir, name)
  try {
    await invoke('fs.create', { path })
    sidebar.invalidate(dir)
    S.state.expanded.add(dir)
    await sidebar.refresh()
    await openFile(path, name)
    setTimeout(() => editor.focus(), 50)
  } catch (err: any) {
    toast(err.message)
  }
}

async function newFolder(dir: string): Promise<void> {
  if (!dir) { await openFolder(); return }
  const name = await prompt({ title: '新建文件夹', label: '文件夹名', placeholder: 'notes' })
  if (!name) return
  try {
    await invoke('fs.mkdir', { path: joinPath(dir, name) })
    sidebar.invalidate(dir)
    S.state.expanded.add(dir)
    await sidebar.refresh()
  } catch (err: any) {
    toast(err.message)
  }
}

async function renameEntry(entry: Entry): Promise<void> {
  const name = await prompt({ title: '重命名', label: '新名称', value: entry.displayName })
  if (!name || name === entry.displayName) return
  const to = joinPath(dirname(entry.path), name + (entry.encrypted ? '.bnenc' : ''))
  try {
    await invoke('fs.rename', { from: entry.path, to })
    const doc = S.state.docs.find((d) => d.path === entry.path)
    if (doc) {
      editor.forget(doc.id)
      doc.path = to
      doc.id = to
      doc.name = name
      doc.ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
      S.setActive(to)
    }
    sidebar.invalidate(dirname(entry.path))
    await sidebar.refresh()
  } catch (err: any) {
    toast(err.message)
  }
}

async function deleteEntry(entry: Entry): Promise<void> {
  const remote = entry.path.startsWith('ssh://')
  const ok = await confirmDialog(
    remote ? '永久删除？' : '移到废纸篓？',
    remote
      ? `「${entry.displayName}」会从远程主机上直接删除，没有回收站，无法恢复。`
      : `「${entry.displayName}」将被移入废纸篓。`,
    true
  )
  if (!ok) return
  try {
    await invoke('fs.trash', { path: entry.path })
    for (const d of S.state.docs.slice()) {
      if (d.path === entry.path || d.path.startsWith(entry.path + '/')) S.closeDoc(d.id)
    }
    sidebar.invalidate(dirname(entry.path))
    await sidebar.refresh()
  } catch (err: any) {
    toast(err.message)
  }
}

async function encryptFolder(dir: string): Promise<void> {
  if (!dir) return
  const ok = await confirmDialog(
    '加密此文件夹？',
    '文件夹内的所有文件会以 AES-256-GCM 加密（扩展名变为 .bnenc），原文件将被删除。\n\n密码不会保存在任何地方，忘记密码将无法恢复数据。'
  )
  if (!ok) return
  const pw = await prompt({ title: '设置密码', label: '密码', password: true, note: '至少 4 位，请务必牢记' })
  if (!pw) return
  const pw2 = await prompt({ title: '确认密码', password: true })
  if (pw2 !== pw) { toast('两次密码不一致'); return }
  try {
    await invoke('vault.create', { path: dir, password: pw, convert: true })
    S.state.vaults.set(dir, false)
    S.state.expanded.delete(dir)
    for (const d of S.state.docs.filter((x) => x.path.startsWith(dir + '/') || x.path === dir)) await S.closeDoc(d.id)
    sidebar.invalidate()
    await sidebar.refresh()
    if (lockedRoot === dir) lockedRoot = null
    S.emit('active')
    toast('已加密并锁定')
  } catch (err: any) {
    toast(err.message)
  }
}

async function removeVaultEncryption(dir: string): Promise<void> {
  const ok = await confirmDialog(
    '解除这个目录的加密？',
    '目录里所有 .bnenc 文件都会被解密还原成普通文件，加密标记随之删除。\n\n这会真正移除保护，不可撤销。'
  )
  if (!ok) return
  const pw = await prompt({ title: '输入密码', label: basename(dir), password: true, confirmText: '解除加密' })
  if (!pw) return
  toast('正在解密，文件较多时请稍候…', 3000)
  try {
    await invoke('vault.remove', { path: dir, password: pw })
    S.state.vaults.delete(dir)
    S.state.expanded.delete(dir)
    sidebar.invalidate()
    await sidebar.refresh()
    toast('已解除加密，目录恢复为普通文件夹')
  } catch (err: any) {
    toast(err.message || '解除失败')
  }
}

async function removeFileEncryption(entry: Entry): Promise<void> {
  const ok = await confirmDialog('解除此文件的加密？', `「${entry.displayName}」会还原成普通文件，保护随之移除。`, true)
  if (!ok) return
  const pw = await prompt({ title: '输入密码', password: true, confirmText: '解除加密' })
  if (!pw) return
  try {
    const res = await invoke<{ path: string }>('vault.decryptFile', { path: entry.path, password: pw })
    sidebar.invalidate(dirname(entry.path))
    await sidebar.refresh()
    toast('已还原为普通文件')
    if (res?.path) await openFile(res.path)
  } catch (err: any) {
    toast(err.message || '解除失败')
  }
}

async function encryptFile(entry: Entry): Promise<void> {
  const ok = await confirmDialog('加密此文件？', `「${entry.displayName}」将被单独加密为 .bnenc 文件，原文件删除。\n\n密码丢失将无法恢复。`)
  if (!ok) return
  const pw = await prompt({ title: '设置密码', label: '密码', password: true, note: '至少 4 位，请务必牢记' })
  if (!pw) return
  const pw2 = await prompt({ title: '确认密码', password: true })
  if (pw2 !== pw) { toast('两次密码不一致'); return }
  try {
    const res = await invoke<{ path: string }>('vault.encryptFile', { path: entry.path, password: pw })
    sidebar.invalidate(dirname(entry.path))
    await sidebar.refresh()
    toast('已加密')
    if (res?.path) await openFile(res.path)
  } catch (err: any) {
    toast(err.message)
  }
}

async function unlockFile(entry: Entry): Promise<void> {
  const pw = await prompt({ title: '解锁文件', label: entry.displayName, password: true, confirmText: '解锁' })
  if (pw === null) return
  try {
    await invoke('vault.unlockFile', { path: entry.path, password: pw })
    toast('已解锁')
    await openFile(entry.path, entry.displayName, false)
  } catch (err: any) {
    toast(err.message || '密码错误')
  }
}

async function lockVault(dir: string): Promise<void> {
  try {
    await invoke('vault.lock', { path: dir })
    S.state.vaults.set(dir, false)
    for (const d of S.state.docs.filter((x) => x.path.startsWith(dir + '/') || x.path === dir)) S.closeDoc(d.id)
    lockedRoot = S.state.roots.includes(dir) ? dir : null
    if (lockedRoot) showLockScreen(dir)
    S.emit('root')
    S.emit('active')
    toast('已锁定')
  } catch (err: any) {
    toast(err.message)
  }
}

/* ---------- copy / cut / paste ---------- */

async function uniquePath(dir: string, name: string): Promise<string> {
  let candidate = joinPath(dir, name)
  if (!(await invoke<boolean>('fs.exists', { path: candidate }).catch(() => false))) return candidate
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; i < 200; i++) {
    candidate = joinPath(dir, `${stem} 副本${i > 1 ? ' ' + i : ''}${ext}`)
    if (!(await invoke<boolean>('fs.exists', { path: candidate }).catch(() => false))) return candidate
  }
  return joinPath(dir, `${stem} 副本 ${Date.now()}${ext}`)
}

async function pasteInto(dir: string): Promise<void> {
  if (!clip) { toast('剪贴板为空'); return }
  const moved = clip.mode === 'cut'
  try {
    const dest = await uniquePath(dir, basename(clip.path))
    if (moved) await invoke('fs.move', { from: clip.path, to: dest })
    else await invoke('fs.copy', { from: clip.path, to: dest })
    if (moved) clip = null
    sidebar.invalidate(dir)
    S.state.expanded.add(dir)
    await sidebar.refresh()
    toast(moved ? '已移动' : '已粘贴')
  } catch (err: any) {
    toast(err.message)
  }
}

async function moveEntry(src: string, destDir: string): Promise<void> {
  if (!src || !destDir) return
  if (src === destDir) return
  if (destDir === src || destDir.startsWith(src + '/')) {
    toast('不能把文件夹移动到它自己的子目录')
    return
  }
  if (dirname(src) === destDir) return
  try {
    const dest = await uniquePath(destDir, basename(src))
    await invoke('fs.move', { from: src, to: dest })
    for (const d of S.state.docs) {
      if (d.path === src || d.path.startsWith(src + '/')) {
        const oldId = d.id
        const newPath = dest + d.path.slice(src.length)
        editor.forget(oldId)
        d.path = newPath
        d.id = newPath
        if (S.state.activeId === oldId) S.state.activeId = newPath
      }
    }
    sidebar.invalidate(dirname(src))
    sidebar.invalidate(destDir)
    S.state.expanded.add(destDir)
    await sidebar.refresh()
    S.emit('active')
    toast(`已移动到「${basename(destDir)}」`)
  } catch (err: any) {
    toast(err.message || '移动失败')
  }
}

/** 从文件树直接往远端目录上传（不用先打开文件走 SFTP） */
async function uploadToRemote(treePath: string): Promise<void> {
  const hit = S.remoteTargetFor(treePath)
  if (!hit) { toast('找不到对应的 SSH 连接，先重新连接一次'); return }
  await uploadFilesToDir(hit.target, hit.abs, {
    refresh: () => { sidebar.invalidate(treePath); void sidebar.refresh() }
  })
}

function entryMenu(entry: Entry, ev: MouseEvent): void {
  const items: any[] = []
  if (entry.isDir) {
    items.push({ label: '在此目录搜索…', icon: 'search', sub: '⌘⇧F', onClick: () => searchInDir(entry.path) })
    items.push({ label: '新建文件', icon: 'file-plus', onClick: () => newFile(entry.path) })
    items.push({ label: '新建文件夹', icon: 'folder-plus', onClick: () => newFolder(entry.path) })
    if (entry.path.startsWith('ssh://')) {
      items.push({ label: '上传文件到此处…', icon: 'upload', onClick: () => void uploadToRemote(entry.path) })
    }
    items.push({ sep: true })
  } else if (entry.path.startsWith('ssh://')) {
    items.push({ label: '上传文件到此目录…', icon: 'upload', onClick: () => void uploadToRemote(dirname(entry.path)) })
    items.push({ sep: true })
  }
  items.push({ label: '拷贝', icon: 'copy', sub: '⌘C', onClick: () => { clip = { mode: 'copy', path: entry.path }; toast(`已拷贝 ${entry.displayName}`) } })
  items.push({ label: '剪切', icon: 'cut', sub: '⌘X', onClick: () => { clip = { mode: 'cut', path: entry.path }; toast(`已剪切 ${entry.displayName}`) } })
  if (clip) items.push({ label: '粘贴到此', icon: 'paste', sub: '⌘V', onClick: () => pasteInto(entry.isDir ? entry.path : dirname(entry.path)) })
  items.push({ sep: true })
  if (!entry.path.startsWith('ssh://')) items.push({ label: revealLabel(), icon: 'external', onClick: () => invoke('ui.reveal', { path: entry.path }) })
  items.push(...pathMenuItems(entry.path))
  items.push({ sep: true })
  items.push({ label: '重命名…', icon: 'pencil', onClick: () => renameEntry(entry) })
  items.push({
    label: entry.path.startsWith('ssh://') ? '永久删除' : '移到废纸篓',
    icon: 'trash',
    danger: true,
    onClick: () => deleteEntry(entry)
  })
  items.push({ sep: true })
  if (entry.isDir) {
    if (entry.vault) {
      items.push(S.state.vaults.get(entry.path)
        ? { label: '锁定目录', icon: 'lock', onClick: () => lockVault(entry.path) }
        : { label: '解锁目录', icon: 'unlock', onClick: () => unlockVault(entry.path) })
      items.push({ label: '解除加密（还原文件）…', icon: 'unlock', danger: true, onClick: () => removeVaultEncryption(entry.path) })
    } else {
      items.push({ label: '加密此文件夹…', icon: 'lock', onClick: () => encryptFolder(entry.path) })
    }
  } else if (entry.encrypted && entry.inVault && entry.vaultRoot) {
    items.push({ label: '解锁所在目录…', icon: 'unlock', onClick: () => unlockVault(entry.vaultRoot!) })
  } else if (entry.encrypted) {
    items.push({ label: '解锁此文件…', icon: 'unlock', onClick: () => unlockFile(entry) })
    items.push({ label: '解除加密（还原文件）…', icon: 'unlock', danger: true, onClick: () => removeFileEncryption(entry) })
  } else {
    items.push({ label: '加密此文件…', icon: 'lock', onClick: () => encryptFile(entry) })
  }
  contextMenu(ev.clientX, ev.clientY, items)
}

/** 本地仓库的 git 动作：走 local.exec（macOS 上 git.ts 已经支持本地路径） */
async function localGitAction(root: string, action: 'fetch' | 'pull' | 'push' | 'commit', message = ''): Promise<void> {
  const label = action === 'fetch' ? '获取' : action === 'pull' ? '拉取' : action === 'push' ? '推送' : '提交'
  const cmd = action === 'fetch' ? 'git fetch --all --prune 2>&1'
    : action === 'pull' ? 'git pull 2>&1'
    : action === 'push' ? 'git push 2>&1'
    : `git add -A && git commit -m ${shq(message)} 2>&1`
  toast(`正在${label}…`, 2000)
  const run = await gitRun(root, cmd, 180)
  const out = (run.stdout || run.stderr || '').trim().split('\n').slice(-3).join('\n')
  toast(out ? out.slice(0, 180) : (run.code === 0 ? `${label}完成` : `${label}失败`), 4000)
  sidebar.invalidate(root)
  await sidebar.refresh()
}

/** 本地根右键菜单里的 Git 分组（只在它是仓库时出现） */
function localGitMenuItems(root: string): any[] {
  const branch = sidebar.gitBranchOf(root)
  if (!branch) return []
  return [
    { label: `Git 面板（${branch}）`, icon: 'git', onClick: () => { S.openGitTab(root, basename(root)) } },
    { label: '获取 git fetch', icon: 'refresh', onClick: () => { void localGitAction(root, 'fetch') } },
    { label: '拉取 git pull', icon: 'arrow-left', onClick: () => { void localGitAction(root, 'pull') } },
    { label: '推送 git push', icon: 'external', onClick: () => { void localGitAction(root, 'push') } },
    { label: '提交全部改动…', icon: 'check', onClick: async () => {
      const msg = await prompt({ title: '提交信息', label: 'git commit -m' })
      if (msg) void localGitAction(root, 'commit', msg)
    } },
    { sep: true }
  ]
}

function rootMenu(root: string, ev: MouseEvent): void {
  const gitItems = root.startsWith('ssh://') ? [] : localGitMenuItems(root)
  contextMenu(ev.clientX, ev.clientY, [
    ...gitItems,
    { label: '在此目录搜索…', icon: 'search', sub: '⌘⇧F', onClick: () => searchInDir(root) },
    { label: '新建文件', icon: 'file-plus', onClick: () => newFile(root) },
    { label: '新建文件夹', icon: 'folder-plus', onClick: () => newFolder(root) },
    ...(root.startsWith('ssh://')
      ? [{ label: '上传文件到此处…', icon: 'upload', onClick: () => void uploadToRemote(root) }]
      : []),
    { sep: true },
    ...(root.startsWith('ssh://') ? [] : [{ label: revealLabel(), icon: 'external', onClick: () => invoke('ui.reveal', { path: root }) }]),
    { label: '拷贝路径（绝对）', icon: 'file', onClick: () => copyText(displayPath(root), '已拷贝绝对路径') },
    { sep: true },
    { label: '加密此文件夹…', icon: 'lock', onClick: () => encryptFolder(root) },
    { label: '解除加密（还原文件）…', icon: 'unlock', danger: true, onClick: () => removeVaultEncryption(root) },
    { label: '从工作区移除', icon: 'close', danger: true, onClick: () => removeRoot(root) }
  ])
}

/* ============================================================
   fs events
   ============================================================ */

const onFsChange = debounce(async (payload: { paths: string[] }) => {
  const dirs = new Set<string>()
  for (const p of payload.paths ?? []) {
    dirs.add(dirname(p))
    // 目录本身的属性变了（例如变成加密目录），父级列表也要失效
    dirs.add(dirname(dirname(p)))
  }
  for (const d of dirs) sidebar.invalidate(d)
  fileIndex = []
  await sidebar.refresh()

  for (const doc of S.state.docs) {
    if (!doc.editable || doc.dirty) continue
    try {
      const st = await invoke<{ mtime: number }>('fs.stat', { path: doc.path })
      if (st && st.mtime > doc.mtime + 0.001) {
        const res = await invoke<{ text?: string; mtime: number }>('fs.read', { path: doc.path })
        if (res.text !== undefined && res.text !== doc.text) {
          doc.text = res.text
          doc.saved = res.text
          doc.mtime = res.mtime
          editor.forget(doc.id)
          if (doc.id === S.state.activeId) {
            editor.setDoc(doc, true)
            previewDocId = ''
            previewText = ''
            S.emit('active')
          }
          S.emit('docs')
        }
      }
    } catch {}
  }
}, 200)

/* ============================================================
   boot
   ============================================================ */

window.addEventListener('error', (ev: any) => {
  invoke('app.log', { line: `JSERR ${ev?.message ?? ''} @${ev?.filename ?? ''}:${ev?.lineno ?? 0}` }).catch(() => {})
})
window.addEventListener('unhandledrejection', (ev: any) => {
  const r = ev?.reason
  invoke('app.log', { line: `JSREJECT ${String(r?.stack ?? r).slice(0, 400)}` }).catch(() => {})
})

let prevActiveId: string | null = null
let lastActiveSeen: string | null = null

const saveSession = debounce(() => {
  const paths = S.state.docs.filter((d) => d.path).map((d) => d.path).slice(0, 12)
  S.state.settings.openDocs = paths
  const left = splitLeftDoc()
  const right = splitRightDoc()
  S.state.settings.splitLeftPath = left?.path ?? ''
  S.state.settings.splitRightPath = right?.path ?? ''
  S.state.settings.activePath = S.activeDoc()?.path ?? ''
  S.saveSettings()
}, 800)

/**
 * 软重启：先把会话落盘，再重载页面。
 * WebView 的 JS 堆和 bmalloc 碎片只有这样才真正还给系统 —— 关标签、清 DOM 都只是让对象可回收，
 * 碎片页仍然留在 WebContent 进程里。终端和未保存的标签会先拦一道。
 */
function softReload(why = '手动'): void {
  const dirty = S.state.docs.filter((d) => d.dirty)
  if (dirty.length) { toast(`还有 ${dirty.length} 个未保存的标签，先保存再释放内存`); return }
  saveSession()
  toast(`正在释放内存（${why}），界面即将重新加载…`, 1500)
  window.setTimeout(() => location.reload(), 900)
}

async function boot(): Promise<void> {
  subscribeErrors(() => renderStatus())

  onEvent('cosmos.ready', (payload: any) => {
    const port = payload?.port
    if (!port) return
    mountCosmos(port)
    if (S.activeDoc()?.kind === 'cosmos') syncActive()
  })
  S.loadSettings()
  applyTheme(S.state.settings.theme, S.state.settings.iconSet)
  buildShell()

  sidebar.setActions({
    open: (entry) => openFile(entry.path, entry.displayName),
    newFile,
    newFolder,
    rename: renameEntry,
    remove: deleteEntry,
    reveal: (entry) => invoke('ui.reveal', { path: entry.path }),
    encrypt: encryptFolder,
    lockVault,
    openVault: (entry) => unlockVault(entry.path),
    contextMenu: entryMenu,
    moveTo: moveEntry,
    moveInto: (src, dir) => moveEntry(src, dir),
    copyInto: async (src, dir) => {
      const dest = await uniquePath(dir, basename(src))
      await invoke('fs.copy', { from: src, to: dest })
      sidebar.invalidate(dir)
      S.state.expanded.add(dir)
      await sidebar.refresh()
      toast(`已复制到「${basename(dir)}」`)
    },
    openFolder,
    openBrowser: () => openBrowser(),
    openTerminal: (ev) => terminalMenu(ev.clientX, ev.clientY),
    openQuickCommands: () => openQuickCommandManager(),
    openSettings,
    removeRoot,
    rootMenu,
    addRemoteRoot: () => addRemoteRoot(),
    removeRemoteRoot: (p) => removeRemoteRoot(p),
    remoteRootMenu: (p, ev) => remoteRootMenu(p, ev),
    multiMenu: (paths, ev) => multiMenu(paths, ev)
  })

  S.setSaveAsHandler(saveAsDoc)
  registerRemoteRoots()
  // 远端下载下来的文件，保存后自动传回去
  S.setAfterSaveHandler((doc) => {
    const backing = remoteBacking.get(doc.path)
    if (!backing) return
    const p = backing.profile
    uploadWithProgress(
      { host: p.host, port: p.port ?? 22, user: p.user ?? 'root', secretId: p.hasPassword ? p.id : undefined },
      doc.path, backing.remote, doc.name
    ).then((res) => { if (res?.error) toast(`同步失败：${res.error}`) }).catch((e) => toast(`同步失败：${e.message}`))
  })

  // 切回窗口 / 切标签时，顺带刷新远程树（节流，避免频繁 ssh）
  let lastRemoteRefresh = 0
  const refreshRemoteTree = (force = false) => {
    const roots = S.state.remoteRoots ?? []
    if (!roots.length) return
    const now = Date.now()
    if (!force && now - lastRemoteRefresh < 2500) return
    lastRemoteRefresh = now
    for (const r of roots) sidebar.invalidateQuiet(remoteRootPath(r))
    sidebar.refresh().catch(() => {})
  }
  ;(window as any).__bnbRefreshRemote = refreshRemoteTree
  window.addEventListener('focus', () => { refreshRemoteTree(); refreshLocalTreeSoon() })
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { refreshRemoteTree(); refreshLocalTreeSoon() }
  })

  // 兜底刷新：FSEvents 偶尔会漏（外部卷、权限变化），窗口回焦时补一次，
  // 2 秒节流，避免频繁重建树。
  let lastLocalRefresh = 0
  const refreshLocalTreeSoon = () => {
    if (S.state.settings.treeTab !== 'local') return
    const now = Date.now()
    if (now - lastLocalRefresh < 2000) return
    lastLocalRefresh = now
    sidebar.refresh().catch(() => {})
  }

  // 终端连接状态变了（连上/断开/重连）就刷新标签栏的小圆点
  subscribeTermState(() => renderTabsBar())

  // 兜底：窗口尺寸变化（含进出全屏、换显示器）时让所有终端重新 fit
  window.addEventListener('resize', () => {
    for (const t of terminals.values()) t.refitSoon()
    window.setTimeout(syncTerminalSizes, 150)
  })

  S.subscribe((kind) => {
    if (kind === 'active') {
      if (lastActiveSeen && lastActiveSeen !== S.state.activeId) prevActiveId = lastActiveSeen
      lastActiveSeen = S.state.activeId
    }
    if (kind === 'active' || kind === 'docs') saveSession()
    // 注意：这里以前每次 active 变化都 refreshRemoteTree()，而「点任意文件/切标签」都会触发 active —
    // 于是点一下文件就要把远程树整个重建一遍：先清空再逐个 ssh 列目录，
    // 表现为「树先折叠再展开」的闪烁，滚动位置也跟着变。
    // 远程树的新鲜度改由窗口回焦 / 切到远程分区 / 手动刷新保证。
    if (kind === 'root') { sidebar.refresh(); renderTitle() }
    else if (kind === 'active' || kind === 'docs') {
      syncActive()
      // 关掉的终端会话要释放
      for (const [id, t] of Array.from(terminals)) {
        if (!S.state.docs.some((d) => d.id === id)) {
          t.dispose(); terminals.delete(id); tabActivity.delete(id); tabActivityAt.delete(id)
        }
      }
      // 关掉的远端文件面板也要从 DOM 和 map 里移除，避免残留面板继续占位
      for (const [id, p] of Array.from(ctx.remotePanels)) {
        if (!S.state.docs.some((d) => d.id === id)) { p.el.remove(); ctx.remotePanels.delete(id) }
      }
      // 关掉的文件标签页不再缓存 CodeMirror 状态（EditorState 含整份文档、语法树与撤销历史）
      editor.retain(new Set(S.state.docs.map((d) => d.id)))
    }
  })

  // 空闲 15 分钟自动锁定所有已解锁的加密目录
  let lastActivity = Date.now()
  const markActive = () => { lastActivity = Date.now() }
  window.addEventListener('keydown', markActive, true)
  window.addEventListener('mousedown', markActive, true)
  window.addEventListener('wheel', markActive, { capture: true, passive: true })
  setInterval(() => {
    if (Date.now() - lastActivity < 15 * 60_000) return
    const unlocked = Array.from(S.state.vaults.entries()).filter(([, ok]) => ok).map(([p]) => p)
    if (!unlocked.length) return
    for (const v of unlocked) {
      invoke('vault.lock', { path: v }).catch(() => {})
      S.state.vaults.set(v, false)
    }
    toast('已空闲 15 分钟，加密目录已自动锁定', 4000)
    sidebar.refresh()
  }, 60_000)

  // 后台挂太久（30 分钟）且没有终端、没有未保存改动时，软重启一次回收内存。
  // 有终端就不动：重载会掐断 ssh 会话。
  let hiddenSince = document.hidden ? Date.now() : 0
  document.addEventListener('visibilitychange', () => {
    hiddenSince = document.hidden ? Date.now() : 0
  })
  setInterval(() => {
    if (!hiddenSince) return
    if (Date.now() - hiddenSince < 30 * 60_000) return
    if (S.state.docs.some((d) => d.kind === 'terminal' || d.dirty)) return
    hiddenSince = 0
    softReload('后台空闲')
  }, 60_000)

  ui.termHost = termHost
  ui.remoteHost = remoteHost
  ctx.ui = ui
  ctx.sidebar = sidebar
  ctx.editor = editor
  ctx.searchDir = searchInDir
  ctx.terminals = terminals
  ctx.aiPanel = aiPanel
  ctx.sync = syncActive
  ctx.browser = browser

  installKeys()
  onEvent('fs.change', (payload) => onFsChange(payload))
  onEvent('ui.fullscreen', (payload: any) => {
    document.documentElement.classList.toggle('fullscreen', !!payload?.value)
    // 全屏切换时视口尺寸会变两次（动画中 + 动画后），这里主动补一次重排，
    // 免得 pty 停在中间尺寸上、tmux 状态行又错位。
    for (const t of terminals.values()) t.refitSoon()
    window.setTimeout(() => { for (const t of terminals.values()) t.refitSoon(); syncTerminalSizes() }, 150)
    window.setTimeout(() => { for (const t of terminals.values()) t.refitSoon(); syncTerminalSizes() }, 400)
  })
  onEvent('pty.data', (payload: any) => {
    if (payload?.id && ptyCaptures.has(payload.id)) {
      const bin = atob(payload.data ?? '')
      const txt = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
      ptyCaptures.set(payload.id, (ptyCaptures.get(payload.id) ?? '') + txt)
    }
    if (payload?.id && payload.data) {
      const bin = atob(payload.data)
      const txt = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
      // 诊断：确认 OSC 52 到底有没有从 pty 读进来（终端选中复制依赖它）
      if (txt.includes(']52;')) {
        const at = txt.indexOf(']52;')
        invoke('app.log', { line: `PTY OSC52 len=${txt.length} head=${txt.slice(Math.max(0, at - 2), at + 12).replace(/[\x00-\x1f]/g, '.')}` }).catch(() => {})
      }
      const prev = (ptyRecent.get(payload.id) ?? '') + txt
      ptyRecent.set(payload.id, prev.length > PTY_RECENT_MAX ? prev.slice(-PTY_RECENT_MAX) : prev)
    }
    let s: TermSession | undefined
    let docId: string | undefined
    for (const [id, t] of terminals) {
      if (t.ptyId === payload?.id) { s = t; docId = id; break }
    }
    if (!s || !payload?.data) return
    const bin = atob(payload.data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    s.write(bytes)
    if (docId) markTabActivity(docId)
  })
  onEvent('pty.exit', (payload: any) => {
    const s = [...terminals.values()].find((t) => t.ptyId === payload?.id)
    if (!s) return
    const code = Number(payload?.code ?? 0)
    const sshOut = ptyRecent.get(payload?.id) ?? ''
    ptyRecent.delete(payload?.id)
    const reason = code === 255 ? classifySshFailure(sshOut) : null
    s.markExited(code)
    invoke('app.log', {
      line: `PTY EXIT kind=${s.profile.kind} name=${s.profile.name} code=${code} usedSecret=${s.usedSecret} retried=${s.retried} reason=${reason?.kind ?? '-'}`
    }).catch(() => {})

    // SSH 失败时绝不能静默变成本地终端：保留标签并给出重连
    if (s.profile.kind === 'ssh') {
      // 只有真的认证失败才提示重输密码；Connection refused / 超时 / 主机密钥都不该弹这个
      if (code === 255 && reason?.kind === 'auth' && s.usedSecret && !s.retried) {
        toast('保存的密码不可用，请手动输入')
        s.restart(false).catch(() => {})
        return
      }
      s.markConnectionFailed(code, reason?.text)
      const why = reason?.text ?? '检查网络/VPN 后点「重连」'
      toast(`SSH 连接失败：${s.profile.user || 'root'}@${s.profile.host}:${s.profile.port || 22}（退出码 ${code}）— ${why}`, 6000)
      return
    }

    // 本地终端退出后关闭标签（SSH 不再走这个分支）
    const doc = S.state.docs.find((d) => d.id === s.docId)
    if (doc && doc.locked) {
      s.write(new TextEncoder().encode('\r\n\x1b[2m[标签已锁定，未被关闭]\x1b[0m\r\n'))
    } else {
      void S.closeDoc(s.docId)
    }
  })

  // 复制/剪切/粘贴快捷键：只在上一次按下鼠标位于文件树时生效
  let pointerInTree = false
  document.addEventListener('mousedown', (ev) => {
    pointerInTree = !!(ev.target as HTMLElement)?.closest?.('.tree')
  }, true)
  window.addEventListener('keydown', (ev) => {
    if (!primary(ev)) return
    if (!pointerInTree) return
    const sel0 = window.getSelection()
    if (sel0 && !sel0.isCollapsed) return
    const target = ev.target as HTMLElement
    if (target?.closest?.('input, textarea, .cm-editor, .md, .pdf-view, .csv-wrap, .ai-panel')) return
    const k = ev.key.toLowerCase()
    const sel = S.state.selected
    if (k === 'c' && sel) {
      ev.preventDefault(); clip = { mode: 'copy', path: sel }; toast('已拷贝')
    } else if (k === 'x' && sel) {
      ev.preventDefault(); clip = { mode: 'cut', path: sel }; toast('已剪切')
    } else if (k === 'v' && clip && sel) {
      ev.preventDefault()
      const dir = S.state.expanded.has(sel) ? sel : dirname(sel)
      pasteInto(dir)
    }
  }, true)

  // 从访达拖文件进窗口
  const fileToBase64 = (f: File): Promise<string> =>
    new Promise((res, rej) => {
      const r = new FileReader()
      r.onload = () => res(String(r.result ?? '').split(',')[1] ?? '')
      r.onerror = () => rej(r.error)
      r.readAsDataURL(f)
    })

  document.addEventListener('dragover', (ev) => {
    if (!ev.dataTransfer?.types.includes('Files')) return
    ev.preventDefault()
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy'
  })

  document.addEventListener('drop', async (ev) => {
    const files = Array.from(ev.dataTransfer?.files ?? [])
    if (!files.length) return
    ev.preventDefault()
    ev.stopPropagation()
    const under = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null
    const row = under?.closest('.tree-row') as HTMLElement | null
    let dir = ''
    if (row && (row.dataset.dir === '1' || row.dataset.root === '1')) dir = row.dataset.path || ''
    else if (browser.visible()) dir = browser.currentDir()
    else dir = S.state.roots[0] ?? ''
    if (!dir) { toast('没有可用的目标目录'); return }
    let n = 0
    for (const f of files) {
      try {
        const target = await uniquePath(dir, f.name)
        const b64 = await fileToBase64(f)
        await invoke('fs.writeBytes', { path: target, base64: b64 })
        n++
      } catch (err: any) {
        toast(`导入 ${f.name} 失败：${err?.message ?? ''}`)
      }
    }
    sidebar.invalidate(dir)
    S.state.expanded.add(dir)
    await sidebar.refresh()
    if (browser.visible()) await browser.refreshAll()
    if (n) toast(`已导入 ${n} 个文件到「${basename(dir)}」`)
  })

  document.addEventListener('contextmenu', (ev) => {
    const target = ev.target as HTMLElement
    if (target.closest('.tree-row') || target.closest('.tab') || target.closest('.md') ||
        target.closest('.cm-editor') || target.closest('.ai-panel') || target.closest('.ai-input')) return
    ev.preventDefault()
  })

  let initial = ''
  let initialFile = ''
  try {
    const info = await invoke<{ initial: string; initialFile: string; samples: string; home: string; platform?: string; defaultShell?: string; temp?: string }>('app.info')
    initial = info.initial || ''
    initialFile = info.initialFile || ''
    samplesPath = info.samples || ''
    homeDir = info.home || ''
    initPlatform({ platform: info.platform, home: info.home, defaultShell: info.defaultShell, temp: info.temp })
  } catch {}

  invoke<boolean>('ui.isFullscreen').then((fs) => {
    document.documentElement.classList.toggle('fullscreen', !!fs)
  }).catch(() => {})

  const wanted = initial ? [initial] : (S.state.settings.roots.length ? S.state.settings.roots : [])
  for (const r of wanted) await allowRoot(r)
  for (const r of wanted) {
    const exists = await invoke('fs.exists', { path: r }).catch(() => false)
    if (exists) await openWorkspace(r)
    else S.state.roots = S.state.roots.filter((x) => x !== r)
  }
  S.state.settings.roots = S.state.roots.slice()
  S.saveSettings()

  if (initialFile) await openFile(initialFile).catch(() => {})
  else if (!initial) {
    const remembered = (S.state.settings.openDocs ?? []).slice(0, 12)
    for (const p of remembered) {
      if (!p) continue
      try {
        const st = await invoke<{ size: number }>('fs.stat', { path: p }).catch(() => null)
        if (!st) continue
        if ((st.size ?? 0) > 2_000_000) continue
        await openFile(p)
      } catch {}
    }
    // 恢复分屏：按路径找回左右两栏的文档（id 每次启动都不同）
    {
      const st = S.state.settings
      if (st.splitEnabled) {
        const leftPath = st.splitLeftPath ?? ''
        const rightPath = st.splitRightPath ?? ''
        const left = S.state.docs.find((d) => d.path === leftPath && d.editable)
        const right = S.state.docs.find((d) => d.path === rightPath && d.editable)
        if (left && right && left.id !== right.id) {
          for (const d of S.state.docs) d.group = 'left'
          right.group = 'right'
          st.splitLeftId = left.id
          st.splitRightId = right.id
          st.splitFocus = 'left'
        } else {
          st.splitEnabled = false
          st.splitLeftId = null
          st.splitRightId = null
        }
        S.saveSettings()
      }
    }
    const activePath = S.state.settings.activePath
    const target = activePath ? S.state.docs.find((d) => d.path === activePath) : null
    if (target) S.setActive(target.id)
  }
  // 先渲染树：草稿恢复是个模态对话框，万一它弹出来（比如强制退出后留了草稿），
  // 界面也已经是可用的，而不是白着等用户点。
  await sidebar.refresh()
  syncActive()
  await offerDraftRecovery()
  syncActive()
  renderTitle()
  if (!S.state.docs.length) setTimeout(() => editor.focus(), 100)
}

;(window as any).__betternotebook = {
  open: (p: string) => openFile(p),
  workspace: (p: string) => openWorkspace(p),
  theme: (id: string) => { S.state.settings.theme = id; applyTheme(id); applyTerminalTheme(); editor.applySettings(); S.emit('active') },
  view: (v: string) => { const d = S.activeDoc(); if (d) S.setView(d, v as any) },
  state: () => S.state,
  invoke: (m: string, a: any) => invoke(m, a),
  openDoc: (p: string) => S.openPath(p),
  // 测试用：当前编辑器光标与选区
  cursorInfo: () => ({ ...cursor, text: editor.selectionText() }),
  check: () => { const d = S.activeDoc(); if (d) runCheck(d) },
  searchDoc: (t: string) => editor.searchFor(t),
  termInput: (t: string) => {
    const d = S.activeDoc()
    const s = d ? terminals.get(d.id) : null
    if (!s?.ptyId) return false
    const bytes = new TextEncoder().encode(t)
    let bin = ''
    bytes.forEach((b) => { bin += String.fromCharCode(b) })
    invoke('pty.write', { id: s.ptyId, data: btoa(bin) }).catch(() => {})
    return true
  },
  ptyRun: async (program: string, args: string[], env: Record<string, string>) => {
    const r = await invoke<{ id: string }>('pty.open', { program, args, env, cols: 80, rows: 24 })
    ptyCaptures.set(r.id, '')
    await new Promise((ok) => setTimeout(ok, 1200))
    const out = ptyCaptures.get(r.id) ?? ''
    ptyCaptures.delete(r.id)
    await invoke('pty.close', { id: r.id }).catch(() => {})
    return out
  },
  openRemoteMock: () => openRemote({ id: 'mock', name: '模拟远端', kind: 'ssh', host: 'mock', user: 'me', port: 22 }),
  // 测试钩子：开一个 PTY（本地或 SSH），按序写入，收集一段时间输出后关闭
  ptyProbe: async (params: any, inputs: string[] = [], waitMs = 4000) => {
    const r = await invoke<{ id: string }>('pty.open', params)
    let out = ''
    const off = onEvent('pty.data', (p: any) => {
      if (p.id !== r.id) return
      try { out += atob(p.data) } catch {}
    })
    await new Promise((ok) => setTimeout(ok, 900))
    for (const text of inputs) {
      await invoke('pty.write', { id: r.id, data: btoa(text) }).catch(() => {})
      await new Promise((ok) => setTimeout(ok, 350))
    }
    await new Promise((ok) => setTimeout(ok, waitMs))
    off()
    await invoke('pty.close', { id: r.id }).catch(() => {})
    return out
  },

  openTerm: (kind: string) => openTerminal({ id: 'local', name: '终端', kind: (kind as any) || 'local' }),
  // 测试钩子：强制关掉分屏（e2e 前重置，避免持久化的分屏状态影响断言）
  resetSplit: () => {
    const s = S.state.settings
    for (const d of S.state.docs) d.group = 'left'
    s.splitEnabled = false
    s.splitLeftId = null
    s.splitRightId = null
    s.splitLeftPath = ''
    s.splitRightPath = ''
    S.saveSettings()
    syncActive()
    return true
  },
  // 测试钩子：调界面字号（n=小时数, follow=是否跟随内容）
  uiType: (n: number, follow = false) => {
    S.state.settings.uiFontSize = n
    S.state.settings.uiFollowContent = follow
    applyUiType(S.state.settings)
    return JSON.stringify({ ui: getComputedStyle(document.documentElement).getPropertyValue('--ui-fs'), row: getComputedStyle(document.documentElement).getPropertyValue('--row-h') })
  },
  // 测试钩子：带进度上传（走真实 native 流式上传 + 进度浮层）
  uploadProbe: (target: Record<string, any>, local: string, to: string, name: string) =>
    uploadWithProgress(target, local, to, name),
  downloadProbe: (target: Record<string, any>, remotePath: string, to: string, name: string) =>
    downloadWithProgress(target, remotePath, to, name),
  type: (t: string) => {
    const d = S.activeDoc()
    if (!d) return
    d.text = t
    d.dirty = t !== d.saved
    editor.setDoc(d, true)
    editor.setIssues(d.path, d.issues)
    S.emit('docs')
  },
  log: (line: string) => invoke('app.log', { line })
}

window.addEventListener('error', (e) => {
  invoke('app.log', { line: `ERR ${e.message} @ ${e.filename}:${e.lineno}:${e.colno}` }).catch(() => {})
})
window.addEventListener('unhandledrejection', (e) => {
  invoke('app.log', { line: `REJECT ${String((e as any).reason?.stack ?? (e as any).reason)}` }).catch(() => {})
})

boot().then(() => {
  const sb = document.querySelector('.sidebar')?.getBoundingClientRect()
  invoke('app.log', {
    line: `BOOT ok theme=${document.documentElement.dataset.theme} win=${innerWidth}x${innerHeight} sidebar=${Math.round(sb?.width ?? 0)} rows=${document.querySelectorAll('.tree-row').length} tabs=${document.querySelectorAll('.tab').length}`
  }).catch(() => {})
}).catch((err) => {
  invoke('app.log', { line: `BOOT FAIL ${String(err?.stack ?? err)}` }).catch(() => {})
  console.error(err)
  document.body.innerHTML = `<div style="padding:40px;font-family:-apple-system;color:#888">onestation2 启动失败：${String(err?.message ?? err)}</div>`
})
