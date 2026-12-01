// 远端上传进度：小浮层显示每个文件的上传进度、速度，可取消。
// 进度事件由 native 侧在写 ssh stdin 的过程中节流发出（remote.uploadProgress）。
import { el } from '../lib/dom'
import { invoke, onEvent } from '../lib/bridge'

type Direction = 'up' | 'down'

interface UploadRow {
  id: string
  kind: Direction
  name: string
  sent: number
  total: number
  startedAt: number
  lastAt: number
  lastSent: number
  rate: number
  node: HTMLElement
  bar: HTMLElement
  meta: HTMLElement
  done: boolean
}

const rows = new Map<string, UploadRow>()
let panel: HTMLElement | null = null
let hideTimer = 0

function human(n: number): string {
  if (!n) return '0 B'
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  if (n >= 1024) return Math.round(n / 1024) + ' KB'
  return n + ' B'
}

function ensurePanel(): HTMLElement {
  if (panel) return panel
  panel = el('div', { class: 'upload-panel hidden' })
  document.body.append(panel)
  return panel
}

function mountRow(r: UploadRow): void {
  const p = ensurePanel()
  p.classList.remove('hidden')
  if (hideTimer) { window.clearTimeout(hideTimer); hideTimer = 0 }

  const bar = el('div', { class: 'upload-bar-fill' }) as HTMLElement
  const meta = el('div', { class: 'upload-meta' }, '准备中…')
  const tag = el('span', { class: `upload-dir ${r.kind}` }, r.kind === 'up' ? '上传' : '下载')
  const title = el('div', { class: 'upload-name', title: r.name }, r.name)
  const cancel = el('button', { class: 'upload-cancel', title: '取消上传' }, '✕') as HTMLButtonElement
  cancel.addEventListener('click', () => {
    if (r.kind === 'up') invoke('remote.uploadCancel', { uploadId: r.id }).catch(() => {})
    else invoke('remote.downloadCancel', { transferId: r.id }).catch(() => {})
    r.meta.textContent = '正在取消…'
  })
  const node = el('div', { class: 'upload-row' },
    el('div', { class: 'upload-head' }, tag, title, cancel),
    el('div', { class: 'upload-bar' }, bar),
    meta)
  r.bar = bar
  r.meta = meta
  r.node = node
  p.append(node)
}

function refreshPanelVisibility(): void {
  if (!panel) return
  if ([...rows.values()].some((r) => !r.done)) return
  hideTimer = window.setTimeout(() => {
    panel?.classList.add('hidden')
    panel?.replaceChildren()
    rows.clear()
  }, 1400)
}

export function trackTransfer(id: string, name: string, kind: Direction, total = 0): void {
  const row: UploadRow = {
    id, kind, name, sent: 0, total,
    startedAt: Date.now(), lastAt: Date.now(), lastSent: 0, rate: 0,
    node: el('div'), bar: el('div'), meta: el('div'), done: false
  }
  rows.set(id, row)
  mountRow(row)
  renderRow(row)
}

function renderRow(r: UploadRow): void {
  const pct = r.total > 0 ? Math.min(100, (r.sent / r.total) * 100) : 0
  r.bar.style.width = `${r.done ? 100 : pct}%`
  if (r.done) return
  const parts = [`${Math.floor(pct)}%`]
  if (r.total > 0) parts.push(`${human(r.sent)} / ${human(r.total)}`)
  else parts.push(human(r.sent))
  if (r.rate > 0) parts.push(`${human(r.rate)}/s`)
  r.meta.textContent = parts.join('  ·  ')
}

export function updateTransfer(id: string, sent: number, total: number): void {
  const r = rows.get(id)
  if (!r || r.done) return
  if (total > 0) r.total = total
  r.sent = Math.max(r.sent, sent)
  const now = Date.now()
  const elapsed = (now - r.lastAt) / 1000
  if (elapsed > 0.2) {
    const delta = r.sent - r.lastSent
    if (delta >= 0) {
      const inst = delta / elapsed
      r.rate = r.rate > 0 ? r.rate * 0.6 + inst * 0.4 : inst
    }
    r.lastAt = now
    r.lastSent = r.sent
  }
  renderRow(r)
}

export function finishTransfer(id: string, ok: boolean, error?: string): void {
  const r = rows.get(id)
  if (!r) return
  r.done = true
  const cancelled = !ok && /取消|cancel/i.test(error || '')
  r.bar.style.width = '100%'
  r.bar.classList.toggle('bad', !ok && !cancelled)
  r.node.classList.add(ok ? 'ok' : cancelled ? 'warn' : 'bad')
  const seconds = Math.max(0.1, (Date.now() - r.startedAt) / 1000)
  r.meta.textContent = ok
    ? `完成 · ${human(r.sent || r.total)} · ${seconds.toFixed(1)}s`
    : cancelled
      ? `已取消 · 已传 ${human(r.sent)}`
      : `失败 · ${(error || '未知错误').slice(0, 80)}`
  r.node.querySelector('.upload-cancel')?.remove()
  refreshPanelVisibility()
}

onEvent('remote.uploadProgress', (p: any) => {
  if (!p?.id) return
  updateTransfer(String(p.id), Number(p.sent) || 0, Number(p.total) || 0)
})
onEvent('remote.downloadProgress', (p: any) => {
  if (!p?.id) return
  updateTransfer(String(p.id), Number(p.received) || 0, Number(p.total) || 0)
})

let seq = 0

/** 带进度上传一个文件；返回 native 的 { ok } 或 { error } */
export async function uploadWithProgress(
  target: Record<string, any>,
  local: string,
  to: string,
  name: string
): Promise<{ error?: string }> {
  const id = `up-${Date.now().toString(36)}-${seq++}`
  trackTransfer(id, name, 'up')
  try {
    const res = await invoke<any>('remote.upload', { ...target, local, to, uploadId: id })
    const error = res?.error ? String(res.error) : undefined
    finishTransfer(id, !error, error)
    return res ?? {}
  } catch (e: any) {
    const msg = e?.message ?? String(e)
    finishTransfer(id, false, msg)
    return { error: msg }
  }
}


/** 带进度下载一个远端文件；失败/取消由 native 清理半截文件 */
export async function downloadWithProgress(
  target: Record<string, any>,
  remotePath: string,
  to: string,
  name: string
): Promise<{ error?: string; path?: string }> {
  const id = `dn-${Date.now().toString(36)}-${seq++}`
  trackTransfer(id, name, 'down')
  try {
    const res = await invoke<any>('remote.download', { ...target, path: remotePath, to, transferId: id })
    const error = res?.error ? String(res.error) : undefined
    finishTransfer(id, !error, error)
    return res ?? {}
  } catch (e: any) {
    const msg = e?.message ?? String(e)
    finishTransfer(id, false, msg)
    return { error: msg }
  }
}
