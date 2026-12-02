import { el, clear } from '../lib/dom'
import { fileIcon, icon } from '../lib/icons'
import type { Doc } from '../lib/store'

export interface TabActions {
  select(id: string): void
  close(id: string): void
  newTab(): void
  closeMenu(id: string, ev: MouseEvent): void
  move(id: string, beforeId: string | null): void
}

let lastActive: string | null = null

export function renderTabs(host: HTMLElement, docs: Doc[], activeId: string | null, actions: TabActions,
                          activity?: Set<string>, states?: Map<string, string>, split?: { right: Doc[] }): void {
  clear(host)
  let dragId: string | null = null
  const nameCounts = new Map<string, number>()
  const rightDocs = split?.right ?? []
  const entries: Array<{ doc: Doc; grp: 'left' | 'right' }> = [
    ...docs.map((d) => ({ doc: d, grp: 'left' as const })),
    ...rightDocs.map((d) => ({ doc: d, grp: 'right' as const }))
  ]
  for (const { doc: d } of entries) nameCounts.set(d.name, (nameCounts.get(d.name) ?? 0) + 1)
  const detailCounts = new Map<string, number>()
  for (const d of docs) {
    if (d.detail) {
      const key = `${d.name}|${d.detail}`
      detailCounts.set(key, (detailCounts.get(key) ?? 0) + 1)
    }
  }
  const detailOrdinals = new Map<string, number>()

  // 标签放在内层滚动容器里，右侧的「＋」固定住，标签再多也不会把它挤出去
  const scroll = el('div', { class: 'tab-scroll' })
  if (!(host as any).__tabWheelBound) {
    ;(host as any).__tabWheelBound = true
    host.addEventListener('wheel', (ev: WheelEvent) => {
      const box = host.querySelector('.tab-scroll') as HTMLElement | null
      if (!box || box.scrollWidth <= box.clientWidth) return
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return
      ev.preventDefault()
      box.scrollLeft += ev.deltaY
    }, { passive: false })
  }

  let lastGrp: 'left' | 'right' | null = null
  for (const { doc, grp } of entries) {
    if (grp === 'right' && lastGrp !== 'right') {
      // 右栏标签组与左栏之间放一条分隔线：一眼能看出它属于右边
      scroll.append(el('div', { class: 'tab-group-sep' }))
    }
    lastGrp = grp
    const active = doc.id === activeId
    const tab = el('div', {
      class: 'tab' + (active ? ' active' : '')
        + (grp === 'right' ? ' in-split' : '')
        + (doc.locked ? ' locked' : '')
        + (activity?.has(doc.id) && !active ? ' has-output' : ''),
      title: (doc.path || doc.name)
        + (doc.detail ? ` · ${doc.detail}` : '')
        + (doc.locked ? '（已锁定，右键解锁）' : ''),
      draggable: 'true',
      dataset: { id: doc.id }
    })
    if (doc.kind === 'terminal') {
      // 左上角圆点表示连接状态：绿=SSH 正常，黄=连接中，红=失败，灰=本地
      const st = states?.get(doc.id) ?? ''
      const kindDot = el('span', {
        class: 'tab-kind-dot st-' + (st || 'local'),
        title: st === 'ok' ? 'SSH 已连接'
          : st === 'bad' ? 'SSH 连接失败'
          : st === 'pending' ? '正在连接…'
          : '本地终端'
      })
      kindDot.style.background = st === 'ok' ? '#3dbf63'
        : st === 'bad' ? '#e05555'
        : st === 'pending' ? '#d9a441'
        : (doc.color || 'var(--fg-3)')
      tab.append(kindDot)
    }

    const ic = el('div', { class: 'ic' })
    if (doc.kind === 'terminal') ic.append(icon('terminal'))
    else if (doc.kind === 'sftp') ic.append(icon('external'))
    else if (doc.kind === 'browser') ic.append(icon('disk'))
    else if (doc.kind === 'cosmos') ic.append(icon('star'))
    else if (doc.kind === 'git') ic.append(icon('git'))
    else ic.append(fileIcon(doc.ext))
    // 标签页保持单色图标：彩色扩展名图标只留给文件树，避免顶栏过于花。
    tab.append(ic, el('div', { class: 'nm' }, doc.name))

    if ((nameCounts.get(doc.name) ?? 0) > 1 && doc.detail) {
      const key = `${doc.name}|${doc.detail}`
      const sameDetail = detailCounts.get(key) ?? 0
      let ord = ''
      if (sameDetail > 1) {
        const n = (detailOrdinals.get(key) ?? 0) + 1
        detailOrdinals.set(key, n)
        ord = `#${n}`
      }
      tab.append(el('span', { class: 'tab-sub', title: doc.detail }, doc.detail))
      if (ord) tab.append(el('span', { class: 'tab-ord', title: `${doc.detail} ${ord}` }, ord))
    }

    const dot = el('div', { class: 'tab-dot' })
    if (doc.issues.length) dot.append(el('div', { class: 'err-dot', title: doc.issues[0].message }))
    else if (doc.dirty) dot.append(el('div', { class: 'dirty' }))
    else if (activity?.has(doc.id) && !active) {
      dot.append(el('div', { class: 'outdot', title: '有新的输出' }))
    }
    tab.append(dot)

    if (doc.locked) {
      const lock = el('div', { class: 'tab-lock', title: '已锁定：右键可解锁' })
      lock.append(icon('lock'))
      tab.append(lock)
    } else {
      const close = el('div', { class: 'close' })
      close.append(icon('close'))
      close.addEventListener('click', (ev) => { ev.stopPropagation(); actions.close(doc.id) })
      tab.append(close)
    }

    tab.addEventListener('click', () => actions.select(doc.id))
    tab.addEventListener('auxclick', (ev) => { if (ev.button === 1) actions.close(doc.id) })
    tab.addEventListener('contextmenu', (ev) => { ev.preventDefault(); actions.closeMenu(doc.id, ev) })

    // 拖动排序
    tab.addEventListener('dragstart', (ev) => {
      dragId = doc.id
      ev.dataTransfer?.setData('application/x-bnb-tab', doc.id)
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move'
      tab.classList.add('dragging')
    })
    tab.addEventListener('dragend', () => {
      dragId = null
      for (const t of Array.from(host.querySelectorAll('.tab'))) {
        t.classList.remove('dragging', 'drop-before', 'drop-after')
      }
    })
    tab.addEventListener('dragover', (ev) => {
      if (!ev.dataTransfer?.types.includes('application/x-bnb-tab')) return
      ev.preventDefault()
      if (dragId === doc.id) return
      const r = tab.getBoundingClientRect()
      const before = ev.clientX < r.left + r.width / 2
      tab.classList.toggle('drop-before', before)
      tab.classList.toggle('drop-after', !before)
    })
    tab.addEventListener('dragleave', () => {
      tab.classList.remove('drop-before', 'drop-after')
    })
    tab.addEventListener('drop', (ev) => {
      ev.preventDefault()
      const src = ev.dataTransfer?.getData('application/x-bnb-tab')
      const r = tab.getBoundingClientRect()
      const before = ev.clientX < r.left + r.width / 2
      tab.classList.remove('drop-before', 'drop-after')
      if (!src || src === doc.id) return
      const idx = docs.findIndex((d) => d.id === doc.id)
      const beforeId = before ? doc.id : (docs[idx + 1]?.id ?? null)
      actions.move(src, beforeId)
    })

    scroll.append(tab)
    if (active && lastActive !== activeId) {
      lastActive = activeId
      requestAnimationFrame(() => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
    }
  }

  host.classList.toggle('dense', entries.length >= 9)
  host.append(scroll)
  // 当前标签必须可见：切到右侧的标签时自动滚过去
  const activeEl = scroll.querySelector('.tab.active') as HTMLElement | null
  if (activeEl) {
    const left = activeEl.offsetLeft
    const right = left + activeEl.offsetWidth
    if (left < scroll.scrollLeft) scroll.scrollLeft = Math.max(0, left - 8)
    else if (right > scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = right - scroll.clientWidth + 8
  }

  const add = el('div', { class: 'tab-add', title: '新建临时文件  ⌘N' })
  add.append(icon('plus'))
  add.addEventListener('click', () => actions.newTab())
  host.append(add)
}
