import { EditorState, EditorSelection, Transaction, type SelectionRange } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { Prec } from '@codemirror/state'

/**
 * 让编辑器里的选择行为对齐 Mac 上的编辑器习惯：
 *
 * 1. 双击 = 按分隔符选词（默认空格、冒号、常见标点；可在设置里改）；
 *    三击 = 选中整行（去掉行尾空白，避免浏览器把行尾空白也涂上选中色）；
 * 2. `⌘↑` / `⌘↓` = 以整行为单位跳，落点在本行行尾，而不是下一行行首。
 *
 * 只用 transactionFilter（作用于「所有」事务，包括手势产生的），
 * 不用 transactionExtender（只作用于 dispatch 产生的事务，且不接受选区）。
 */
/** 行内文本的选区：去掉行尾空白，且不含换行（含换行会让浏览器把整行空白都涂上选中色） */
/** 双击选中的“分隔符”：遇到这些字符就断开。可以在设置里改。 */
export const DEFAULT_SELECT_DELIMS = ' \t:;,()[]{}<>"\'`，。；、（）【】'
let selectDelims = DEFAULT_SELECT_DELIMS

export function setSelectDelims(chars: string): void {
  // 注意：允许只用空格当分隔符（trim 会把 " " 变成空串），所以只判断长度
  selectDelims = (chars ?? '').length ? chars : DEFAULT_SELECT_DELIMS
}

export function getSelectDelims(): string {
  return selectDelims
}

/** 双击按分隔符选词：只选光标所在的这一段，不越过分隔符 */
function tokenSelection(state: EditorState, pos: number): EditorSelection {
  return EditorSelection.create([tokenRange(state, pos)])
}

function tokenRange(state: EditorState, pos: number): SelectionRange {
  const line = state.doc.lineAt(pos)
  const text = line.text
  const isDelim = (ch: string) => ch === '' || selectDelims.includes(ch)
  let i = Math.min(Math.max(pos - line.from, 0), Math.max(0, text.length - 1))
  if (!text.length) return EditorSelection.cursor(line.from)
  if (isDelim(text[i]) && i > 0 && !isDelim(text[i - 1])) i -= 1
  let a = i
  let b = i + 1
  while (a > 0 && !isDelim(text[a - 1])) a--
  while (b < text.length && !isDelim(text[b])) b++
  if (a >= b) return EditorSelection.cursor(pos)
  return EditorSelection.range(line.from + a, line.from + b)
}

function lineTextSelection(state: EditorState, pos: number): EditorSelection {
  const doc = state.doc
  const line = doc.lineAt(pos)
  let end = line.to
  while (end > line.from && /\s/.test(doc.sliceString(end - 1, end))) end--
  return EditorSelection.single(line.from, end)
}

export function editorLineSelection(): Extension {
  return [
    EditorView.domEventHandlers({
      dblclick: (ev, view) => {
        const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY }, false)
        if (typeof pos !== 'number' || pos < 0) return false
        // 双击按分隔符选词（默认空格、冒号、标点等），不再粗暴地选整行
        view.dispatch({ selection: tokenSelection(view.state, pos) })
        // 不主动 focus：焦点可能正被预览围标，越界设焦点会让上面的 dispatch 落空
        view.requestMeasure()
        return true
      },
      // 三击：CodeMirror 默认会选中「整行 + 换行」，WebKit 会因此把行尾到容器右边
      // 的空白也涂成选中色。这里直接吞掉，退回和双击一样的「只选这一行的文本」。
      mousedown: (ev, view) => {
        if (ev.button !== 0 || ev.detail < 3) return false
        const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY }, false)
        if (typeof pos !== 'number' || pos < 0) return false
        view.dispatch({ selection: lineTextSelection(view.state, pos) })
        ev.preventDefault()
        return true
      }
    }),
    // 物理按键（真机 Cmd-↓ 等）：在 keydown 阶段经 Prec.highest 解释器转成具体任务
    Prec.highest(keymap.of([
      {
        key: 'Mod-ArrowDown',
        run: (view) => moveWholeLine(view, 1),
        shift: (view) => moveWholeLine(view, 1, true)
      },
      {
        key: 'Mod-ArrowUp',
        run: (view) => moveWholeLine(view, -1),
        shift: (view) => moveWholeLine(view, -1, true)
      }
    ])),
    // 兜底：CodeMirror 自己的输入方式（输入法 / 语音）产生的「落到行首」也吸附
    EditorState.transactionFilter.of((tr) => fixLineLanding(tr))
  ]
}

/**
 * 把「落到某一行行首」的光标吸附回上一行的行尾。
 * 只在没有选区（光标）的情况下处理，扩选、拖选一律不碰。
 */
function fixLineLanding(tr: Transaction) {
  if (tr.docChanged) return tr
  const prev = tr.startState.selection.main
  const next = tr.newSelection.main
  if (!prev.empty || !next.empty) return tr
  const pos = next.head
  if (pos === prev.head || pos === 0) return tr
  const doc = tr.state.doc
  const line = doc.lineAt(pos)
  // 只处理「正好落在行首」的情况：⌘↑/⌘↓ 的默认落点
  if (pos !== line.from) return tr
  // 只处理“相邻行之间”的吸附：跳转到定义/行号可能一次跨很多行，
  // 那种情况必须老老实实落在目标行行首（否则会显示成上一行）
  if (doc.lineAt(prev.head).number !== line.number - 1) return tr
  const end = pos - 1
  if (end <= 0 || doc.lineAt(end).to !== end) return tr
  if (doc.lineAt(end).from !== prevLineStart(doc, end)) return tr
  // 同一事务里追加：把光标留在上一行行尾
  return [tr, { selection: EditorSelection.single(end), sequential: true }]
}

function prevLineStart(doc: any, end: number): number {
  return doc.lineAt(end).from
}

/**
 * 整行跳（⌘↑ / ⌘↓ 的语义）：
 *   ⌘↓：光标不在行尾 → 跳到本行行尾；已在行尾 → 跳到下一行行尾
 *   ⌘↑：光标不在行首 → 跳到本行行首；已在行首 → 跳到上一行行首
 * 选区版本（⌘⇧↓）保持锚点不动，按整行扩展。
 */
export function moveWholeLine(view: EditorView, dir: 1 | -1, extend = false): boolean {
  const doc = view.state.doc
  const sel = view.state.selection.main
  const head = sel.head

  let target: number
  if (dir > 0) {
    const line = doc.lineAt(head)
    if (head < line.to) target = line.to
    else if (line.to < doc.length) target = doc.lineAt(line.to + 1).to
    else target = doc.length
  } else {
    const line = doc.lineAt(head)
    if (head > line.from) target = line.from
    else if (line.from > 0) target = doc.lineAt(line.from - 1).from
    else target = 0
  }

  view.dispatch({
    selection: extend ? EditorSelection.range(sel.anchor, target) : EditorSelection.single(target),
    scrollIntoView: true
  })
  return true
}

/**
 * 让编辑器根节点带上 `has-selection`：
 * 有选区时把「当前行底色」关掉，双击选整行只高亮真正的文本，右侧空白不再整行反色。
 */
export function activeLineSelectionGuard(): Extension {
  const sync = (view: EditorView) => {
    const has = view.state.selection.ranges.some((r) => !r.empty)
    view.dom.classList.toggle('has-selection', has)
  }
  return ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) { sync(view) }
      update(u: ViewUpdate) {
        if (u.selectionSet || u.docChanged) sync(u.view)
      }
    }
  )
}
