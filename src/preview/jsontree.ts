// JSON 树形预览：只在展开时构建子节点。
// 目的有两个：大 JSON 打开不再一次性渲染几万个 DOM 节点；
// 并且层级/类型一眼可见（键、字符串、数字、布尔、null 用不同颜色）。
import { el } from '../lib/dom'

const MAX_CHILDREN = 60      // 单个容器一次最多渲染多少个子节点
const AUTO_EXPAND_DEPTH = 2  // 前两层默认展开，再深就要手动点

type JsonType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

function typeOf(v: unknown): JsonType {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') return 'object'
  return typeof v as JsonType
}

function countLabel(v: unknown): string {
  if (Array.isArray(v)) return `${v.length} 项`
  if (v && typeof v === 'object') return `${Object.keys(v as object).length} 个键`
  return ''
}

function leafEl(v: unknown): HTMLElement {
  const t = typeOf(v)
  const s = el('span', { class: `json-val json-${t}` })
  if (t === 'string') s.textContent = JSON.stringify(v)
  else if (t === 'null') s.textContent = 'null'
  else s.textContent = String(v)
  return s
}

function keyEl(key: string | null, index: boolean): HTMLElement | null {
  if (key === null) return null
  return el('span', { class: `json-key${index ? ' json-index' : ''}` }, key)
}

/** 一个节点：容器节点可折叠，叶子节点只有一行 */
function nodeEl(key: string | null, value: unknown, depth: number, indexKey: boolean): HTMLElement {
  const t = typeOf(value)
  const wrap = el('div', { class: 'json-node' })
  const row = el('div', { class: 'json-row' })
  wrap.append(row)

  const isContainer = t === 'object' || t === 'array'
  const k = keyEl(key, indexKey)
  if (k) {
    row.append(k)
    row.append(el('span', { class: 'json-sep' }, ':'))
  }

  if (!isContainer) {
    row.append(leafEl(value))
    return wrap
  }

  const kids = el('div', { class: 'json-kids' })
  const toggle = el('span', { class: 'json-toggle' }, '▸') as HTMLElement
  const head = el('span', { class: `json-head json-${t}` }, t === 'array' ? '[' : '{')
  const tail = el('span', { class: 'json-tail' }, t === 'array' ? ']' : '}')
  const count = el('span', { class: 'json-count' }, countLabel(value))

  row.append(toggle, head, count, tail)
  wrap.append(kids)

  let built = false
  let shown = 0
  const entries = () => (Array.isArray(value)
    ? value.map((v, i) => [String(i), v, true] as [string, unknown, boolean])
    : Object.entries(value as Record<string, unknown>).map(([kk, vv]) => [kk, vv, false] as [string, unknown, boolean]))

  const appendChunk = () => {
    const list = entries()
    const next = list.slice(shown, shown + MAX_CHILDREN)
    for (const [kk, vv, idx] of next) kids.append(nodeEl(kk, vv, depth + 1, idx))
    shown += next.length
    if (shown < list.length) {
      const more = el('button', { class: 'json-more' }, `显示更多（剩 ${list.length - shown}）`)
      more.addEventListener('click', (ev) => {
        ev.stopPropagation()
        more.remove()
        appendChunk()
      })
      kids.append(more)
    }
  }

  const expand = () => {
    if (!built) { built = true; appendChunk() }
    kids.hidden = false
    toggle.textContent = '▾'
    wrap.classList.add('open')
  }
  const collapse = () => {
    kids.hidden = true
    toggle.textContent = '▸'
    wrap.classList.remove('open')
  }
  const flip = () => (kids.hidden ? expand() : collapse())
  row.addEventListener('click', (ev) => {
    ev.stopPropagation()
    flip()
  })
  wrap.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); flip() }
  })
  row.tabIndex = 0

  if (depth < AUTO_EXPAND_DEPTH) expand()
  else collapse()
  return wrap
}

export interface JsonTreeOptions {
  /** 截断的文件：解析出来一定失败，直接给提示而不是抛错 */
  truncated?: boolean
}

export function renderJsonTree(host: HTMLElement, text: string, opts: JsonTreeOptions = {}): void {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (err: any) {
    const box = el('div', { class: 'json-error' })
    box.append(el('div', { class: 'json-error-title' }, '无法解析为 JSON'))
    box.append(el('div', { class: 'json-error-msg' }, String(err?.message ?? err)))
    if (opts.truncated) {
      box.append(el('div', { class: 'json-error-hint' }, '文件已被截断（只读显示前 2MB），内容不完整所以解析失败。'))
    }
    const pre = el('pre', { class: 'json-raw' }, text.slice(0, 200_000))
    box.append(pre)
    host.append(box)
    return
  }
  const root = el('div', { class: 'json-tree' })
  root.append(nodeEl(null, data, 0, false))
  host.append(root)
}
