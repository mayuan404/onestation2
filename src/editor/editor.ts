import { Compartment, EditorState, StateEffect, StateField, type Extension } from '@codemirror/state'
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars,
  Decoration, WidgetType, ViewPlugin, type DecorationSet, type ViewUpdate
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { searchKeymap, highlightSelectionMatches, search, openSearchPanel, setSearchQuery, SearchQuery, getSearchQuery } from '@codemirror/search'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput, syntaxHighlighting, HighlightStyle, getIndentUnit } from '@codemirror/language'
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete'
import { tags as t } from '@lezer/highlight'
import { setDiagnostics, lintGutter, linter, type Diagnostic } from '@codemirror/lint'
import { currentTheme } from '../ui/theme'
import { editorLineSelection, activeLineSelectionGuard } from './lineselect'
import type { Doc } from '../lib/store'

const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword], class: 'tok-kw' },
  { tag: [t.string, t.special(t.string), t.regexp], class: 'tok-str' },
  { tag: [t.number, t.bool, t.null, t.atom], class: 'tok-num' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], class: 'tok-com' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], class: 'tok-fn' },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], class: 'tok-type' },
  { tag: [t.propertyName, t.definition(t.propertyName)], class: 'tok-prop' },
  // YAML 的普通标量（没有引号的值）在 lezer 里是 content；不映射就永远是正文色，
  // 键和值糊成一片 —— 这是 YAML「看不出结构」的主因之一
  { tag: [t.content], class: 'tok-val' },
  { tag: [t.brace, t.squareBracket], class: 'tok-punct' },
  { tag: [t.operator, t.operatorKeyword], class: 'tok-op' },
  { tag: [t.punctuation, t.bracket, t.separator], class: 'tok-punct' },
  { tag: [t.tagName, t.angleBracket], class: 'tok-tag' },
  { tag: [t.attributeName, t.attributeValue], class: 'tok-attr' },
  { tag: [t.heading], class: 'tok-heading' },
  { tag: [t.link, t.url], class: 'tok-link' },
  { tag: [t.emphasis], class: 'tok-emph' },
  { tag: [t.strong], class: 'tok-strong' },
  { tag: [t.meta, t.annotation, t.processingInstruction], class: 'tok-meta' },
  { tag: [t.constant(t.variableName), t.constant(t.propertyName)], class: 'tok-const' },
  { tag: [t.invalid], class: 'tok-invalid' }
])

export interface BlameInfo {
  line: number
  text: string
  title: string
  hash: string
}

// ---------- 缩进参考线 ----------
// CodeMirror 没有内置 indent guide。YAML 完全靠缩进表达层级，没有参考线时
// 二十几行的嵌套根本看不出属于哪个键。这里按行首空格数给每一层画一条 1px 竖线。
function buildIndentGuides(view: EditorView): DecorationSet {
  const cw = view.defaultCharacterWidth
  if (!cw || cw < 1) return Decoration.none
  const unit = getIndentUnit(view.state) || 2
  const out = []
  for (const range of view.visibleRanges) {
    let pos = range.from
    while (pos <= range.to) {
      const line = view.state.doc.lineAt(pos)
      let spaces = 0
      while (spaces < line.text.length && line.text.charCodeAt(spaces) === 32) spaces++
      const levels = Math.floor(spaces / unit)
      if (levels > 0 && levels < 40) {
        const images: string[] = []
        const positions: string[] = []
        const sizes: string[] = []
        for (let i = 1; i <= levels; i++) {
          images.push('linear-gradient(to right, var(--indent-guide) 0 1px, transparent 1px)')
          positions.push(`${Math.round(i * unit * cw)}px 0`)
          sizes.push('1px 100%')
        }
        out.push(Decoration.line({
          attributes: {
            style: `background-image:${images.join(',')};background-position:${positions.join(',')};background-size:${sizes.join(',')};background-repeat:no-repeat`
          }
        }).range(line.from))
      }
      pos = line.to + 1
    }
  }
  return Decoration.set(out, true)
}

const indentGuidesExtension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) { this.decorations = buildIndentGuides(view) }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.geometryChanged) this.decorations = buildIndentGuides(u.view)
    }
  },
  { decorations: (v) => v.decorations }
)

// ---------- YAML 标量着色 ----------
// lezer-yaml 把无引号标量统一标成 content，于是 true / 0.4 / null 和普通字符串同色，
// 整屏只有「键蓝、值白」两种颜色，层级和类型都糊在一起。
// 这里按值的内容补一层判定：布尔、null、数字各给一个颜色（对齐 VSCode 的 YAML 观感）。
const YAML_NUM = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/
const YAML_BOOL = /^(true|false)$/i
const YAML_NULL = /^(null|~)$/i

function buildYamlScalars(view: EditorView): DecorationSet {
  const out = []
  for (const range of view.visibleRanges) {
    let pos = range.from
    while (pos <= range.to) {
      const line = view.state.doc.lineAt(pos)
      const text = line.text
      const m = /^(\s*(?:-\s+)?)([^:#\s][^:#]*?)\s*:/.exec(text)
      if (m) {
        const colon = text.indexOf(':', m[1].length + m[2].length)
        if (colon >= 0) {
          const after = text.slice(colon + 1)
          const lead = (after.match(/^\s+/) ?? [''])[0].length
          const value = after.slice(lead).replace(/\s+$/, '')
          // 引号字符串 / 块标量 / 锚点别名交给 lezer 自己的标签
          if (value && !/^["'|>{[&*!]/.test(value)) {
            const cls = YAML_BOOL.test(value) ? 'tok-bool' : YAML_NULL.test(value) ? 'tok-null' : YAML_NUM.test(value) ? 'tok-num' : ''
            if (cls) {
              const start = line.from + colon + 1 + lead
              out.push(Decoration.mark({ class: cls }).range(start, start + value.length))
            }
          }
        }
      }
      pos = line.to + 1
    }
  }
  return Decoration.set(out, true)
}

const yamlScalarExtension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) { this.decorations = buildYamlScalars(view) }
    update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.decorations = buildYamlScalars(u.view) }
  },
  { decorations: (v) => v.decorations }
)

const setBlameEffect = StateEffect.define<BlameInfo | null>()

class BlameWidget extends WidgetType {
  constructor(readonly info: BlameInfo) { super() }
  eq(other: BlameWidget): boolean {
    return other.info.text === this.info.text && other.info.line === this.info.line
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-blame'
    span.textContent = this.info.text
    span.title = this.info.title
    ;(span as any).__blame = this.info
    return span
  }
  ignoreEvent(): boolean { return false }
}

const blameField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(setBlameEffect)) continue
      if (!e.value) return Decoration.none
      const info = e.value
      const n = Math.min(Math.max(1, info.line), tr.state.doc.lines)
      const line = tr.state.doc.line(n)
      return Decoration.set([Decoration.widget({ widget: new BlameWidget(info), side: 1 }).range(line.to)])
    }
    return deco
  },
  provide: (f) => EditorView.decorations.from(f)
})

function baseTheme(dark: boolean): Extension {
  return EditorView.theme(
    {
      '&': { height: '100%', backgroundColor: 'transparent', color: 'var(--fg)', fontSize: 'var(--editor-font-size)' },
      '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: 'var(--editor-line-height)', overflow: 'auto' },
      '.cm-content': { padding: '12px 0 45vh', caretColor: 'var(--accent)' },
      '.cm-line': { padding: '0 20px 0 10px' },
      '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--fg-3)', border: 'none', paddingLeft: '10px' },
      '.cm-lineNumbers .cm-gutterElement': { padding: '0 10px 0 4px', minWidth: '30px' },
      '.cm-activeLine': { backgroundColor: 'var(--active-line)' },
      // 有选区（尤其双击选整行）时不画当前行底色：否则整行空白都像被选中
      '&.has-selection .cm-activeLine, &.has-selection .cm-activeLineGutter': { backgroundColor: 'transparent' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg-2)' },
      '.cm-selectionBackground': { backgroundColor: 'var(--sel) !important' },
      '&.cm-focused .cm-selectionBackground': { backgroundColor: 'var(--sel) !important' },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
      '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-soft)', outline: 'none', borderRadius: '2px' },
      '.cm-selectionMatch': { backgroundColor: 'var(--search-hit-selection)' },
      '.cm-foldPlaceholder': { backgroundColor: 'var(--panel-2)', border: 'none', color: 'var(--fg-3)', padding: '0 6px', borderRadius: '4px' },
      '.cm-foldGutter span': { color: 'var(--fg-3)' },
      '.cm-tooltip': { backgroundColor: 'var(--elev)', border: '1px solid var(--line)', borderRadius: '8px', boxShadow: 'var(--shadow)', color: 'var(--fg)' },
      '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--fg)' },
      '.cm-searchMatch': {
        backgroundColor: 'var(--search-hit-bg)',
        color: 'var(--search-hit-fg)',
        outline: '1px solid var(--search-hit-border)',
        borderRadius: '2px'
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: 'var(--search-hit-active-bg)',
        color: 'var(--search-hit-active-fg)',
        outline: '2px solid var(--search-hit-active-border)'
      }
    },
    { dark }
  )
}

type LangLoader = () => Promise<Extension>

function langLoader(ext: string): LangLoader | null {
  const js = ext === 'js' || ext === 'mjs' || ext === 'cjs'
  const jsx = ext === 'jsx'
  const ts = ext === 'ts' || ext === 'mts' || ext === 'cts'
  const tsx = ext === 'tsx'
  if (js || jsx || ts || tsx) {
    return () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: ts || tsx, jsx: jsx || tsx }))
  }
  switch (ext) {
    case 'html': case 'htm': case 'vue': case 'svelte':
      return () => import('@codemirror/lang-html').then((m) => m.html())
    case 'css': case 'scss': case 'less':
      return () => import('@codemirror/lang-css').then((m) => m.css())
    case 'json': case 'jsonc':
      return () => import('@codemirror/lang-json').then((m) => m.json())
    case 'md': case 'markdown':
      return () => import('@codemirror/lang-markdown').then((m) => m.markdown())
    case 'py': case 'pyw':
      return () => import('@codemirror/lang-python').then((m) => m.python())
    case 'go':
      return () => import('@codemirror/lang-go').then((m) => m.go())
    case 'rs':
      return () => import('@codemirror/lang-rust').then((m) => m.rust())
    case 'c': case 'h': case 'cc': case 'cpp': case 'cxx': case 'hpp': case 'hh': case 'm': case 'mm':
      return () => import('@codemirror/lang-cpp').then((m) => m.cpp())
    case 'java':
      return () => import('@codemirror/lang-java').then((m) => m.java())
    case 'php':
      return () => import('@codemirror/lang-php').then((m) => m.php())
    case 'xml': case 'svg': case 'plist':
      return () => import('@codemirror/lang-xml').then((m) => m.xml())
    case 'yaml': case 'yml':
      return () => import('@codemirror/lang-yaml').then((m) => m.yaml())
    case 'sql':
      return () => import('@codemirror/lang-sql').then((m) => m.sql())
    case 'sh': case 'bash': case 'zsh': case 'fish':
      return () => import('@codemirror/legacy-modes/mode/shell').then((m) => import('@codemirror/language').then((l) => l.StreamLanguage.define(m.shell)))
    case 'toml':
      return () => import('@codemirror/legacy-modes/mode/toml').then((m) => import('@codemirror/language').then((l) => l.StreamLanguage.define(m.toml)))
    case 'ini': case 'conf':
      return () => import('@codemirror/legacy-modes/mode/properties').then((m) => import('@codemirror/language').then((l) => l.StreamLanguage.define(m.properties)))
    default:
      return null
  }
}

export interface EditorContextInfo {
  /** 视口坐标，菜单就弹在这里 */
  x: number
  y: number
  /** 右键落点所在行（1 基） */
  line: number
  /** 右键落点所在列（1 基） */
  col: number
  /** 该行完整文本 */
  lineText: string
  /** 当前选区文本（没有选区时为空串） */
  selected: string
  hasSelection: boolean
}

export class Editor {

  view: EditorView
  /** setState 切换文档时会触发 docChanged，这段时间不能当成用户输入 */
  private syncing = false
  private bigTimer: any = null
  private doc: Doc | null = null
  private langComp = new Compartment()
  private yamlComp = new Compartment()
  private wrapComp = new Compartment()
  private themeComp = new Compartment()
  private states = new Map<string, EditorState>()
  /** 缓存上限：一份 EditorState 带着整份文档文本、语法树和撤销历史，留太多会一直涨 */
  private static MAX_CACHED_STATES = 6
  /** 每个文档的滚动位置：setState 会把滚动归零，切回标签时需要手动恢复 */
  private scrollMemo = new Map<string, number>()
  private langToken = 0
  /** 已加载的语言扩展缓存 + 当前已应用的语言，避免每次都重新异步加载/重配 */
  private langCache = new Map<string, Extension>()
  private appliedLangExt = ''
  private appliedYaml = false
  onChange: (text: string) => void = () => {}
  onCursor: (info: { line: number; col: number; selChars: number; selLines: number; lines: number }) => void = () => {}
  /** 点击行尾 blame 标注（参数是提交 hash） */
  onBlameClick: (info: BlameInfo) => void = () => {}
  /** 右键：交回给主程序弹自定义菜单（原生菜单在那里被拦掉了） */
  onContextMenu: (info: EditorContextInfo) => void = () => {}
  /** ⌘+点击：跳到定义（传行号与列号，主程序自己取词） */
  onMetaClick: (info: { line: number; col: number; lineText: string }) => void = () => {}

  constructor(host: HTMLElement) {
    this.view = new EditorView({
      parent: host,
      state: EditorState.create({ doc: '', extensions: this.extensions(false, null) })
    })
    // 搜索面板的计数：面板是 CM 自己渲染的，没有 update 钩子可依赖，
    // 用低频定时器刷新（面板不存在时立即返回，开销可以忽略）。
    window.setInterval(() => this.refreshSearchCount(), 250)
  }

  /** 在搜索面板里显示「当前/总数」：直接读面板里的输入框，不依赖 CM 的搜索状态 */
  private refreshSearchCount(): void {
    try {
      const panels = Array.from(document.querySelectorAll('.cm-search.cm-panel')) as HTMLElement[]
      const panel = panels.find((p) => p.getClientRects().length > 0) ?? panels[0] ?? null
      if (!panel) return
      const input = panel.querySelector('input[name="search"]') as HTMLInputElement | null
      if (!input) return
      if (!input.dataset.countBound) {
        input.dataset.countBound = '1'
        input.addEventListener('input', () => this.refreshSearchCount())
        for (const cb of Array.from(panel.querySelectorAll('input[type="checkbox"]'))) {
          cb.addEventListener('change', () => this.refreshSearchCount())
        }
      }
      let out = panel.querySelector('.cm-search-count') as HTMLElement | null
      if (!out) {
        out = document.createElement('span')
        out.className = 'cm-search-count'
        panel.append(out)
      }
      const needle = input.value
      if (!needle) { out.textContent = ''; return }
      const host = panel.closest('.cm-editor') as HTMLElement | null
      const owner = (host && EditorView.findFromDOM(host)) || this.view
      const text = owner.state.doc.toString()
      const caseSensitive = !!(panel.querySelector('input[name="case"]') as HTMLInputElement | null)?.checked
      const wholeWord = !!(panel.querySelector('input[name="word"]') as HTMLInputElement | null)?.checked
      const useRe = !!(panel.querySelector('input[name="re"]') as HTMLInputElement | null)?.checked
      const starts: number[] = []
      if (useRe) {
        try {
          const re = new RegExp(needle, caseSensitive ? 'g' : 'gi')
          let m: RegExpExecArray | null
          while ((m = re.exec(text))) { starts.push(m.index); if (m.index === re.lastIndex) re.lastIndex++ }
        } catch { out.textContent = '正则有误'; out.classList.add('empty'); return }
      } else {
        const hay = caseSensitive ? text : text.toLowerCase()
        const nd = caseSensitive ? needle : needle.toLowerCase()
        let i = hay.indexOf(nd)
        while (i >= 0) {
          if (!wholeWord || !/\w/.test(text[i - 1] ?? '') && !/\w/.test(text[i + nd.length] ?? '')) starts.push(i)
          i = hay.indexOf(nd, i + 1)
        }
      }
      const selFrom = owner.state.selection.main.from
      let index = 0
      for (const st of starts) if (st <= selFrom) index++
      out.textContent = starts.length ? `${index || 0}/${starts.length}` : '无结果'
      out.classList.toggle('empty', starts.length === 0)
    } catch { /* 面板关掉的瞬间可能拿不到 DOM，忽略 */ }
  }

  private extensions(dark: boolean, lang: Extension | null): Extension[] {
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter({ openText: '▾', closedText: '▸' }),
      lintGutter(),
      linter((view) => this.buildDiags(view.state, this.doc?.issues ?? [])),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      bracketMatching(),
      closeBrackets(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      syntaxHighlighting(highlightStyle),
      indentGuidesExtension,
      this.themeComp.of(baseTheme(dark)),
      this.langComp.of(lang ?? []),
      this.yamlComp.of([]),
      this.wrapComp.of([]),
      blameField,
      EditorView.domEventHandlers({
        contextmenu: (ev, view) => {
          const hit = view.posAtCoords({ x: ev.clientX, y: ev.clientY })
          const pos = hit ?? view.state.selection.main.head
          const line = view.state.doc.lineAt(Math.min(pos, view.state.doc.length))
          const sel = view.state.selection.main
          const selected = sel.empty ? '' : view.state.sliceDoc(sel.from, sel.to)
          ev.preventDefault()
          ev.stopPropagation()
          this.onContextMenu({
            x: ev.clientX,
            y: ev.clientY,
            line: line.number,
            col: Math.min(pos, line.to) - line.from + 1,
            lineText: line.text,
            selected,
            hasSelection: !sel.empty
          })
          return true
        },
        mousedown: (ev, view) => {
          // ⌘+点击 = 跳转到定义（在 blame 判断之前，避免抢焦点逻辑）
          if (ev.button === 0 && ev.metaKey && ev.detail === 1) {
            const p = view.posAtCoords({ x: ev.clientX, y: ev.clientY }, false)
            if (typeof p === 'number') {
              const ln = view.state.doc.lineAt(p)
              this.onMetaClick({ line: ln.number, col: Math.min(p, ln.to) - ln.from + 1, lineText: ln.text })
              ev.preventDefault()
              return true
            }
          }
          const t = (ev.target as HTMLElement | null)?.closest?.('.cm-blame') as HTMLElement | null
          if (!t) return false
          const info = (t as any).__blame as BlameInfo | undefined
          if (info) { ev.preventDefault(); this.onBlameClick(info) }
          return true
        }
      }),
      // 双击选整行 + ⌘↑/⌘↓ 以整行为单位跳（落点在本行行尾）
      editorLineSelection(),
      activeLineSelectionGuard(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        indentWithTab
      ]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !this.syncing) {
          // 大文件每次都 toString 会很贵：合并成 180ms 一次
          if (u.state.doc.length > 200_000) {
            clearTimeout(this.bigTimer)
            this.bigTimer = setTimeout(() => this.onChange(this.view.state.doc.toString()), 180)
          } else {
            this.onChange(u.state.doc.toString())
          }
        }
        if (u.selectionSet || u.docChanged) {
          const sel = u.state.selection.main
          const line = u.state.doc.lineAt(sel.head)
          const selText = sel.from !== sel.to ? u.state.sliceDoc(sel.from, sel.to) : ''
          this.onCursor({
            line: line.number,
            col: sel.head - line.from + 1,
            selChars: selText.length,
            selLines: selText ? selText.split('\n').length : 0,
            lines: u.state.doc.lines
          })
        }
      })
    ]
  }

  /** 更新行尾的 blame 标注（null = 清掉） */
  setBlame(info: BlameInfo | null): void {
    this.view.dispatch({ effects: setBlameEffect.of(info) })
  }

  /** 当前光标所在行号（1 起） */
  currentLine(): number {
    const pos = this.view.state.selection.main.head
    return this.view.state.doc.lineAt(pos).number
  }

  setDoc(doc: Doc | null, force = false): void {
    // 重复设置同一份文档（分屏时每次 syncActive 都会调用）直接忽略：
    // 重建 EditorState 会重排整屏、重配语法高亮——表现就是「切标签时文字颜色闪一下」，
    // 更糟的是缓存里的 state 可能是旧的，会把刚输入的内容顶回去。
    if (!force && doc && this.doc && doc.id === this.doc.id) return
    this.syncing = true
    try {
      this.setDocInner(doc)
    } finally {
      this.syncing = false
    }
  }

  private setDocInner(doc: Doc | null): void {
    if (this.doc && this.doc.id !== doc?.id) {
      this.states.set(this.doc.id, this.view.state)
      this.scrollMemo.set(this.doc.id, this.view.scrollDOM.scrollTop)
    }
    this.doc = doc
    if (!doc) {
      this.view.setState(EditorState.create({ doc: '', extensions: this.extensions(this.isDark(), null) }))
      return
    }
    const cached = this.states.get(doc.id)
    if (cached) {
      this.view.setState(cached)
    } else {
      // 语言扩展已经加载过就直接带上，避免首帧素色、下一帧才着色（切标签时的“颜色闪一下”）
      const ext = (doc.ext || '').toLowerCase()
      const cachedLang = this.langCache.get(ext) ?? null
      const st = EditorState.create({ doc: doc.text, extensions: this.extensions(this.isDark(), cachedLang) })
      this.view.setState(st)
      this.states.set(doc.id, st)
      this.appliedLangExt = cachedLang ? ext : ''
    }
    this.trimStates()
    // setState 后滚动被重置：等一帧布局完成再恢复上次的位置
    const target = this.scrollMemo.get(doc.id) ?? 0
    requestAnimationFrame(() => {
      if (this.doc?.id !== doc.id) return
      this.view.scrollDOM.scrollTop = target
      this.view.requestMeasure()
      requestAnimationFrame(() => {
        if (this.doc?.id === doc.id) this.view.scrollDOM.scrollTop = target
      })
    })
    this.loadLanguage(doc)
  }

  private isDark(): boolean {
    return currentTheme().dark
  }

  private loadLanguage(doc: Doc): void {
    const ext = (doc.ext || '').toLowerCase()
    const isYaml = ext === 'yaml' || ext === 'yml'
    this.view.dom.dataset.lang = ext
    if (this.appliedYaml !== isYaml) {
      this.appliedYaml = isYaml
      this.view.dispatch({ effects: this.yamlComp.reconfigure(isYaml ? yamlScalarExtension : []) })
    }
    if (this.appliedLangExt === ext) return
    const token = ++this.langToken
    const cached = this.langCache.get(ext)
    if (cached) {
      this.appliedLangExt = ext
      this.view.dispatch({ effects: this.langComp.reconfigure(cached) })
      return
    }
    const loader = langLoader(doc.ext)
    if (!loader) {
      this.appliedLangExt = ext
      this.view.dispatch({ effects: this.langComp.reconfigure([]) })
      return
    }
    loader().then((e) => {
      this.langCache.set(ext, e)
      if (token !== this.langToken) return
      this.appliedLangExt = ext
      this.view.dispatch({ effects: this.langComp.reconfigure(e) })
    }).catch(() => {})
  }

  applySettings(): void {
    this.view.dispatch({
      effects: [
        this.themeComp.reconfigure(baseTheme(this.isDark())),
        this.wrapComp.reconfigure([this.wrapEnabled ? EditorView.lineWrapping : []])
      ]
    })
    // re-run language for current doc so cached states get it too
    if (this.doc) this.loadLanguage(this.doc)
  }

  private wrapEnabled = false
  setWrap(on: boolean): void {
    this.wrapEnabled = on
    this.view.dispatch({ effects: this.wrapComp.reconfigure(on ? EditorView.lineWrapping : []) })
  }

  /** 大纲/搜索结果用：跳转到指定行并把该行放到视口顶部附近 */
  gotoLine(line: number): void {
    const total = this.view.state.doc.lines
    const n = Math.max(1, Math.min(line, total))
    const ln = this.view.state.doc.line(n)
    this.view.dispatch({
      selection: { anchor: ln.from },
      effects: EditorView.scrollIntoView(ln.from, { y: 'start', yMargin: 32 })
    })
    this.view.focus()
  }

  focus(): void { this.view.focus() }

  /** 立即把大文件里挂起的改动同步出去（保存前调用） */
  flush(): void {
    if (!this.bigTimer) return
    clearTimeout(this.bigTimer)
    this.bigTimer = null
    this.onChange(this.view.state.doc.toString())
  }

  openSearch(): void {
    this.view.focus()
    openSearchPanel(this.view)
  }

  searchFor(text: string): void {
    openSearchPanel(this.view)
    this.view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: text })) })
    this.view.focus()
  }

  selectionText(): string {
    const s = this.view.state.selection.main
    return s.from === s.to ? '' : this.view.state.sliceDoc(s.from, s.to)
  }

  /** 剪切：返回被剪掉的文本并删除选区 */
  cutSelection(): string {
    const text = this.selectionText()
    if (!text) return ''
    this.replaceSelection('')
    return text
  }

  replaceSelection(text: string): void {
    const s = this.view.state.selection.main
    this.view.dispatch({ changes: { from: s.from, to: s.to, insert: text }, selection: { anchor: s.from + text.length } })
    this.view.focus()
  }

  insertAtCursor(text: string): void {
    const s = this.view.state.selection.main
    this.view.dispatch({ changes: { from: s.head, insert: text } })
    this.view.focus()
  }

  private buildDiags(state: EditorState, issues: { line: number; message: string; severity?: string }[]): Diagnostic[] {
    const diags: Diagnostic[] = []
    for (const it of issues) {
      const lineNo = Math.min(Math.max(1, it.line), state.doc.lines)
      const l = state.doc.line(lineNo)
      diags.push({
        from: l.from,
        to: l.to,
        severity: (it.severity === 'warning' ? 'warning' : 'error') as any,
        message: it.message || '语法错误'
      })
    }
    return diags
  }

  /** Show syntax diagnostics for the given path (ignored if another doc is active). */
  setIssues(path: string, issues: { line: number; message: string; severity?: string }[]): void {
    if (!this.doc || this.doc.path !== path) return
    this.view.dispatch(setDiagnostics(this.view.state, this.buildDiags(this.view.state, issues)))
  }

  clearIssues(): void {
    this.view.dispatch(setDiagnostics(this.view.state, []))
  }

  /** Discard cached state (e.g. file changed on disk and needs reload). */
  forget(id: string): void {
    this.states.delete(id)
    this.scrollMemo.delete(id)
  }

  /** 关闭标签页后回收：只保留还开着的文档的 EditorState */
  retain(ids: Set<string>): void {
    for (const id of Array.from(this.states.keys())) {
      if (id === this.doc?.id || ids.has(id)) continue
      this.states.delete(id)
      this.scrollMemo.delete(id)
    }
  }

  /** 超过上限时丢最久没用的（Map 保持插入顺序，最前面就是用得最少的） */
  private trimStates(): void {
    while (this.states.size > Editor.MAX_CACHED_STATES) {
      let victim: string | null = null
      for (const id of this.states.keys()) {
        if (id !== this.doc?.id) { victim = id; break }
      }
      if (!victim) return
      this.states.delete(victim)
      this.scrollMemo.delete(victim)
    }
  }

  scrollToLine(line: number): void {
    const st = this.view.state
    const l = st.doc.line(Math.min(Math.max(1, line), st.doc.lines))
    this.view.dispatch({
      selection: { anchor: l.from },
      effects: EditorView.scrollIntoView(l.from, { y: 'center' }),
      scrollIntoView: true
    })
    this.view.focus()
  }
}
