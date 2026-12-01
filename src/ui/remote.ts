import { invoke } from '../lib/bridge'
import { uploadWithProgress } from './uploads'
import { el, clear } from '../lib/dom'
import { dirname, humanSize, relativeTime } from '../lib/files'
import { fileIcon, icon, iconColor } from '../lib/icons'
import { openSheet, toast } from './overlays'
import type { TermProfile } from './terminal'

interface REntry { name: string; isDir: boolean; size: number; mode: string; mtime?: number }

/** 列表排序方式：名称 / 类型 / 修改时间（新的在前）；目录始终排在最前 */
type SortMode = 'name' | 'type' | 'time'

const SORT_LABEL: Record<SortMode, string> = { name: '名称', type: '类型', time: '时间' }
const SORT_STORE = 'sws.remoteSort'

function loadSortMode(): SortMode {
  try {
    const v = localStorage.getItem(SORT_STORE)
    if (v === 'name' || v === 'type' || v === 'time') return v
  } catch { /* 隐私模式读不到就算了 */ }
  return 'name'
}

/** 远端操作需要的连接信息（面板和文件树都归约成这个形状） */
export interface RemoteTarget {
  host?: string
  port?: number
  user?: string
  secretId?: string
  mockLocal?: boolean
}

type ConflictChoice = 'overwrite' | 'rename' | 'skip' | 'overwriteAll' | 'renameAll' | 'cancel'

export interface UploadSummary {
  uploaded: number
  renamed: number
  skipped: number
  failed: number
  cancelled: boolean
}

/* ---------------- 上传 ---------------- */

function joinRemote(dir: string, name: string): string {
  const base = dir.replace(/\/+$/, '')
  if (!base || base === '.') return `/${name}`
  return `${base}/${name}`
}

/** Finder 风格的重名后缀：report.pdf → report (1).pdf */
function withCopySuffix(name: string, n: number): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return `${name} (${n})`
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`
}

function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name
  for (let i = 1; i < 1000; i++) {
    const next = withCopySuffix(name, i)
    if (!taken.has(next)) return next
  }
  return withCopySuffix(name, Date.now())
}

async function remoteNames(target: RemoteTarget, dir: string): Promise<Set<string> | null> {
  const res = await invoke<any>('remote.list', { ...target, path: dir }).catch(() => null)
  if (!res || res.error || !Array.isArray(res.entries)) return null
  return new Set((res.entries as REntry[]).map((e) => e.name))
}

function askConflict(name: string, remaining: number, suggestion: string): Promise<ConflictChoice> {
  return new Promise((resolve) => {
    let done = false
    openSheet('远端已存在同名文件', (body, close) => {
      const modal = body.parentElement as HTMLElement
      const pick = (choice: ConflictChoice) => {
        if (done) return
        done = true
        close()
        resolve(choice)
      }
      const btn = (label: string, cls: string, choice: ConflictChoice) => {
        const b = el('button', { class: cls }, label)
        b.addEventListener('click', () => pick(choice))
        return b
      }
      body.append(el('div', { class: 'conflict-name' }, name))
      const note = el('div', { class: 'conflict-note' },
        remaining > 1 ? `远端已有同名文件；还有 ${remaining - 1} 个文件待上传，可以一并决定。` : '远端已有同名文件。')
      note.append(el('span', {}, `保留两者会存成 `), el('code', {}, suggestion), el('span', {}, '。'))
      body.append(note)
      modal.append(el('div', { class: 'actions' },
        btn('跳过', 'ghost', 'skip'),
        btn('覆盖', 'ghost', 'overwrite'),
        btn('保留两者', 'primary', 'rename')))
      if (remaining > 1) {
        modal.append(el('div', { class: 'actions' },
          btn(`其余 ${remaining - 1} 个全部覆盖`, 'ghost', 'overwriteAll'),
          btn(`其余 ${remaining - 1} 个全部保留`, 'ghost', 'renameAll')))
      }
      modal.append(el('div', { class: 'actions' }, btn('取消上传', 'ghost', 'cancel')))
    }, 420)
  })
}

/**
 * 选本地文件 → 上传到远端某个目录。
 * 远端已有同名文件时逐个询问（覆盖 / 保留两者加 (1) / 跳过），也可一次决定余下的。
 */
export async function uploadFilesToDir(
  target: RemoteTarget,
  dir: string,
  opts: { refresh?: () => void } = {}
): Promise<UploadSummary | null> {
  const files = await invoke<string[]>('ui.pickFiles').catch(() => [])
  if (!files?.length) return null

  const taken = await remoteNames(target, dir)
  const summary: UploadSummary = { uploaded: 0, renamed: 0, skipped: 0, failed: 0, cancelled: false }
  let overwriteAll = false
  let renameAll = false

  for (let i = 0; i < files.length; i++) {
    const local = files[i]
    const original = local.split('/').pop() || local
    let name = original
    let action: 'overwrite' | 'rename' | 'skip' = 'overwrite'

    if (taken?.has(original)) {
      if (overwriteAll) action = 'overwrite'
      else if (renameAll) action = 'rename'
      else {
        const choice = await askConflict(original, files.length - i, freeName(original, taken))
        if (choice === 'cancel') { summary.cancelled = true; break }
        if (choice === 'skip') action = 'skip'
        else if (choice === 'overwriteAll') { overwriteAll = true; action = 'overwrite' }
        else if (choice === 'renameAll') { renameAll = true; action = 'rename' }
        else action = choice === 'rename' ? 'rename' : 'overwrite'
      }
    }

    if (action === 'skip') { summary.skipped++; continue }
    if (action === 'rename' && taken) {
      name = freeName(original, taken)
      if (name !== original) summary.renamed++
    }

    const to = joinRemote(dir, name)
    const res = await uploadWithProgress(target as unknown as Record<string, any>, local, to, name)
    if (res?.error) {
      summary.failed++
      toast(`${name}: ${String(res.error).slice(0, 60)}`, 4000)
      continue
    }
    summary.uploaded++
    taken?.add(name)
  }

  const bits: string[] = []
  if (summary.uploaded) bits.push(`已上传 ${summary.uploaded} 个文件`)
  if (summary.renamed) bits.push(`${summary.renamed} 个重命名`)
  if (summary.skipped) bits.push(`跳过 ${summary.skipped}`)
  if (summary.failed) bits.push(`失败 ${summary.failed}`)
  if (!bits.length) bits.push(summary.cancelled ? '已取消上传' : '没有文件被上传')
  toast(bits.join('，'), 3000)

  opts.refresh?.()
  return summary
}


export interface RemoteDeps {
  openLocal: (path: string, name: string) => void
  toast: (msg: string, ms?: number) => void
  menu: (x: number, y: number, items: any[]) => void
  prompt: (opts: any) => Promise<string | null>
}

export class RemotePanel {
  readonly el: HTMLElement
  readonly profile: TermProfile
  private deps: RemoteDeps
  private pathBar: HTMLInputElement
  private list: HTMLElement
  private status: HTMLElement
  private entries: REntry[] = []
  path = '.'
  private req = 0
  private cache = new Map<string, { entries: REntry[]; at: number }>()
  private selected: string | null = null
  private selectedEntry: REntry | null = null
  private sortMode: SortMode = loadSortMode()

  constructor(profile: TermProfile, deps: RemoteDeps) {
    this.profile = profile
    this.deps = deps
    this.pathBar = el('input', { class: 'browser-path', spellcheck: 'false' }) as HTMLInputElement
    this.list = el('div', { class: 'browser-list' })
    this.status = el('div', { class: 'browser-status' })

    const mk = (ic: string, title: string, fn: () => void) => {
      const b = el('button', { class: 'browser-btn', title })
      b.append(icon(ic))
      b.addEventListener('click', fn)
      return b
    }
    const up = mk('arrow-left', '上一级', () => this.load(dirname(this.path === '.' ? '.' : this.path)))
    up.style.transform = 'rotate(90deg)'
    const bar = el('div', { class: 'browser-bar' },
      up,
      this.pathBar,
      mk('refresh', '刷新', () => this.load(this.path, true))
    )
    // 排序方式：名称 / 类型 / 时间，选择记在 localStorage，下次打开还是这个
    const sortBtn = el('button', { class: 'browser-btn wide', title: '排序方式' },
      `排序：${SORT_LABEL[this.sortMode]}`) as HTMLButtonElement
    sortBtn.addEventListener('click', () => {
      const r = sortBtn.getBoundingClientRect()
      const items = (['name', 'type', 'time'] as SortMode[]).map((m) => ({
        label: m === 'name' ? '按名称' : m === 'type' ? '按类型（扩展名）' : '按修改时间（新的在前）',
        icon: this.sortMode === m ? 'check' : undefined,
        sub: this.sortMode === m ? '当前' : undefined,
        onClick: () => {
          if (this.sortMode === m) return
          this.sortMode = m
          try { localStorage.setItem(SORT_STORE, m) } catch { /* ignore */ }
          sortBtn.textContent = `排序：${SORT_LABEL[m]}`
          this.render()
        }
      }))
      this.deps.menu(r.left, r.bottom + 4, items)
    })
    bar.append(sortBtn, mk('close', '关闭', () => (this.deps as any).onClose?.()))
    const dlBtn = el('button', { class: 'term-file-btn', title: '把选中的文件下载到本机（会先选保存位置）' }, '下载')
    dlBtn.addEventListener('click', () => {
      if (!this.selectedEntry) { this.deps.toast('先选中一个文件'); return }
      if (this.selectedEntry.isDir) { this.deps.toast('目录不能直接下载'); return }
      this.downloadTo(this.selectedEntry.name)
    })
    const upBtn = el('button', { class: 'term-file-btn', title: '从本机选择文件上传到当前目录' }, '上传')
    upBtn.addEventListener('click', () => this.upload())
    bar.insertBefore(dlBtn, bar.lastElementChild)
    bar.insertBefore(upBtn, bar.lastElementChild)
    this.pathBar.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { this.load(this.pathBar.value.trim()); (ev.target as HTMLElement).blur() }
    })
    this.el = el('div', { class: 'browser remote' }, bar, this.list, this.status)
    this.el.style.display = 'flex'
  }

  private target(): RemoteTarget {
    return { host: this.profile.host, port: this.profile.port ?? 22, user: this.profile.user ?? 'root',
             secretId: this.profile.hasPassword ? this.profile.id : undefined,
             mockLocal: this.profile.host === 'mock' }
  }

  async load(path: string, force = false): Promise<void> {
    const cached = this.cache.get(path)
    if (cached && !force) {
      // 回退/前进先用缓存立即渲染，再在后台刷新
      this.path = path
      this.pathBar.value = path
      this.entries = cached.entries
      this.selected = null
      this.selectedEntry = null
      this.render()
      if (Date.now() - cached.at > 15_000) this.fetch(path, true)
      return
    }
    this.pathBar.value = path
    this.list.innerHTML = '<div class="browser-empty">读取中…</div>'
    this.status.textContent = '读取中…'
    await this.fetch(path, false)
  }

  private async fetch(path: string, background: boolean): Promise<void> {
    const token = ++this.req
    if (background) this.status.textContent = '刷新中…'
    try {
      const res = await invoke<any>('remote.list', { ...this.target(), path })
      if (token !== this.req) return
      if (res?.error) {
        if (!background) {
          this.list.innerHTML = ''
          this.list.append(el('div', { class: 'browser-empty' }, String(res.error).slice(0, 300)))
          this.status.textContent = '读取失败'
        } else {
          this.status.textContent = `${this.entries.length} 项 · ${this.profile.user}@${this.profile.host}`
        }
        return
      }
      const entries = (res?.entries ?? []) as REntry[]
      this.entries = entries
      this.path = path
      this.cache.set(path, { entries, at: Date.now() })
      this.render()
    } catch (err: any) {
      if (token !== this.req) return
      if (!background) {
        this.list.innerHTML = ''
        this.list.append(el('div', { class: 'browser-empty' }, String(err?.message ?? err)))
        this.status.textContent = '读取失败'
      } else {
        this.status.textContent = `${this.entries.length} 项 · ${this.profile.user}@${this.profile.host}`
      }
    }
  }

  private join(name: string): string {
    return this.path === '.' || this.path === '/' ? `${this.path === '/' ? '' : ''}/${name}` : `${this.path.replace(/\/$/, '')}/${name}`
  }

  /** 目录始终在前，组内按当前排序方式排列 */
  private sortEntries(entries: REntry[]): REntry[] {
    const byName = (a: REntry, b: REntry) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    const ext = (e: REntry) => {
      const i = e.name.lastIndexOf('.')
      return i <= 0 ? '\uffff' : e.name.slice(i + 1).toLowerCase()
    }
    return entries.slice().sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      if (this.sortMode === 'type' && !a.isDir) {
        const d = ext(a).localeCompare(ext(b))
        if (d !== 0) return d
        return byName(a, b)
      }
      if (this.sortMode === 'time') {
        const d = (b.mtime ?? 0) - (a.mtime ?? 0)
        if (d !== 0) return d
        return byName(a, b)
      }
      return byName(a, b)
    })
  }

  private render(): void {
    clear(this.list)
    if (!this.entries.length) this.list.append(el('div', { class: 'browser-empty' }, '空目录'))
    const sorted = this.sortEntries(this.entries)
    for (const e of sorted) {
      const row = el('div', {
        class: 'browser-row' + (e.isDir ? ' is-dir' : ''),
        dataset: { path: this.join(e.name) }
      })
      const nameCell = el('div', { class: 'b-name' })
      const ic = el('span', { class: 'b-ic' + (e.isDir ? ' is-dir' : '') })
      if (e.isDir) {
        ic.append(icon('folder'))
      } else {
        const ext = e.name.includes('.') ? e.name.split('.').pop()!.toLowerCase() : ''
        ic.append(fileIcon(ext))
        const c = iconColor(ext)
        if (c) ic.style.color = c
      }
      nameCell.append(ic, el('span', { class: 'b-text' }, e.name))
      row.append(
        nameCell,
        el('div', { class: 'b-size' }, e.isDir ? '' : humanSize(e.size)),
        el('div', { class: 'b-time' }, e.mtime ? relativeTime(e.mtime) : '')
      )
      row.addEventListener('click', () => {
        this.selected = e.name
        this.selectedEntry = e
        for (const r of Array.from(this.list.querySelectorAll('.browser-row'))) {
          r.classList.toggle('selected', r === row)
        }
      })
      row.addEventListener('dblclick', () => { if (e.isDir) this.load(this.join(e.name)) })
      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault()
        this.deps.menu(ev.clientX, ev.clientY, [
          e.isDir
            ? { label: '进入', icon: 'folder-open', onClick: () => this.load(this.join(e.name)) }
            : { label: '下载到…', icon: 'external', onClick: () => this.downloadTo(e.name) },
          { label: '上传文件到此处…', icon: 'plus', onClick: () => this.upload(e.isDir ? this.join(e.name) : this.path) },
          { sep: true },
          { label: '新建文件夹…', icon: 'folder-plus', onClick: () => this.mkdir() },
          { label: '重命名…', icon: 'pencil', onClick: () => this.rename(e.name) },
          { label: '删除', icon: 'trash', danger: true, onClick: () => this.remove(e.name) }
        ])
      })
      this.list.append(row)
    }
    this.status.textContent = `${this.entries.length} 项 · ${this.profile.user}@${this.profile.host}`
  }

  private async upload(dir = this.path): Promise<void> {
    await uploadFilesToDir(this.target(), dir, {
      refresh: () => {
        this.cache.delete(dir.replace(/\/$/, '') || '.')
        this.cache.delete(this.path)
        void this.load(this.path, true)
      }
    })
  }

  private async downloadTo(name: string): Promise<void> {
    const target = await invoke<string | null>('ui.savePanel', { name }).catch(() => null)
    if (!target) return
    this.deps.toast('正在下载…', 1500)
    const res = await invoke<any>('remote.download', { ...this.target(), path: this.join(name), to: target })
      .catch((e) => ({ error: e.message }))
    if (res?.error) this.deps.toast(String(res.error).slice(0, 80), 4000)
    else this.deps.toast(`已下载到 ${target.split('/').pop()}`, 2500)
  }

  private async mkdir(): Promise<void> {
    const name = await this.deps.prompt({ title: '新建文件夹', label: '名称' })
    if (!name) return
    await invoke('remote.mkdir', { ...this.target(), path: this.join(name) }).catch(() => {})
    this.cache.delete(this.path)
    await this.load(this.path, true)
  }

  private async rename(name: string): Promise<void> {
    const next = await this.deps.prompt({ title: '重命名', label: '新名称', value: name })
    if (!next || next === name) return
    await invoke('remote.rename', { ...this.target(), from: this.join(name), to: this.join(next) }).catch(() => {})
    this.cache.delete(this.path)
    await this.load(this.path, true)
  }

  private async remove(name: string): Promise<void> {
    await invoke('remote.remove', { ...this.target(), path: this.join(name) }).catch(() => {})
    this.cache.delete(this.path)
    await this.load(this.path, true)
  }
}
