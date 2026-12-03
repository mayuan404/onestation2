// RPC bridge to the native shell.

import { recordError } from './errors'

export interface BetterNoteBookReply { id: number; ok: boolean; result: any; error: any }

type Pending = { resolve: (v: any) => void; reject: (e: any) => void; silent?: boolean }

const pending = new Map<number, Pending>()
let seq = 0
const listeners = new Map<string, Set<(payload: any) => void>>()

// macOS: WKWebView message handler；Windows: WebView2 postMessage
// 一次性迁移：旧 scheme（betternotebook://local）的 localStorage 由原生层读出来交给我们，
// 写到新 origin（onestation2://local）后再刷新一次页面。
;(window as any).__onestation2ImportLegacy = (raw: string) => {
  try {
    const data = JSON.parse(raw || '{}') as Record<string, string>
    let changed = false
    for (const [k, v] of Object.entries(data)) {
      const nk = k.replace(/betternotebook/g, 'onestation2')
      const prev = localStorage.getItem(nk)
      if (!prev) { localStorage.setItem(nk, v); changed = true; continue }
      // 新 origin 可能已经被“空设置”占位了：设置项按 roots 数量取更全的那份
      if (nk.endsWith('.settings.v1')) {
        try {
          const a = JSON.parse(prev) as any
          const b = JSON.parse(v) as any
          if ((a?.roots?.length ?? 0) < (b?.roots?.length ?? 0)) {
            localStorage.setItem(nk, v)
            changed = true
          }
        } catch {}
      }
    }
    if (changed) location.reload()
  } catch {}
}

const wkHandler = (window as any).webkit?.messageHandlers?.onestation2
const webview2 = (window as any).chrome?.webview
const hasNative = typeof wkHandler !== 'undefined' || typeof webview2 !== 'undefined'

const settle = (msg: BetterNoteBookReply) => {
  const p = pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  if (msg.ok) p.resolve(msg.result)
  else {
    const err = new Error(String(msg.error))
    // 树在轮询一个已被删掉的目录时，ENOENT 是常态而不是故障：调用方可以要求静默
    if (!p.silent) recordError(err.message)
    p.reject(err)
  }
}

;(window as any).__onestation2Reply = settle

;(window as any).__onestation2Event = (msg: { name: string; payload: any }) => {
  const set = listeners.get(msg.name)
  if (set) set.forEach((fn) => fn(msg.payload))
}

if (webview2) {
  webview2.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data
    if (!msg) return
    if (typeof msg.id === 'number') settle(msg as BetterNoteBookReply)
    else if (typeof msg.event === 'string') {
      const set = listeners.get(msg.event)
      if (set) set.forEach((fn) => fn(msg.payload))
    }
  })
}

export function invoke<T = any>(method: string, params: Record<string, any> = {},
                                opts: { silent?: boolean } = {}): Promise<T> {
  if (!hasNative) return Promise.reject(new Error('未在 onestation2 应用中运行'))
  return new Promise<T>((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject, silent: opts.silent })
    if (wkHandler) wkHandler.postMessage({ id, method, params })
    else webview2.postMessage({ id, method, params })
  })
}

export function onEvent(name: string, fn: (payload: any) => void): () => void {
  if (!listeners.has(name)) listeners.set(name, new Set())
  listeners.get(name)!.add(fn)
  return () => listeners.get(name)?.delete(fn)
}

export function nativeAvailable(): boolean {
  return hasNative
}

export function isWebView2(): boolean {
  return typeof webview2 !== 'undefined'
}

/** Open a path in the in-app viewer (Windows 走本地 http 服务，macOS 走自定义协议). */
export function fileURL(path: string): string {
  if (webview2) {
    const bytes = new TextEncoder().encode(path)
    let binary = ''
    for (const b of bytes) binary += String.fromCharCode(b)
    const token = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${location.origin}/__file/${token}`
  }
  return 'onestation2://file' + path.split('/').map((seg, i) => (i === 0 ? '' : encodeURIComponent(seg))).join('/')
}
