// 界面层字号系统。
//
// 之前界面文字散落在 10.5 / 11 / 11.5 / 12 / 12.5 / 13 六个近邻字号上，
// 内容区却是可调的 14–22，两者关系没有约束，看起来就"说不上来哪里别扭"。
//
// 现在只保留三档，并且行高由字号派生（不再写死像素）：
//   --ui-fs     界面默认（默认 12.5）
//   --ui-fs-sm  元信息（≈ 0.88×）
//   --ui-fs-lg  强调（+0.5）
//   --row-h / --tab-h / --tabbar-h / --term-head-h / --statusbar-h 都由字号算出来
//
// 「跟随内容字号」打开时，界面字号 = 编辑字号 / 1.2（内容 15 ↔ 界面 12.5），
// 这样用户把内容调到 18 时，界面会一起放大，层级比例不散。
import type { Settings } from './store'

export const UI_FS_DEFAULT = 12.5
/** 内容字号与界面字号的基准比例 */
export const CONTENT_UI_RATIO = 1.2

export function uiTypeScale(s: Settings): { base: number; sm: number; lg: number } {
  const content = Number(s.fontSize) || 14
  const raw = s.uiFollowContent
    ? content / CONTENT_UI_RATIO
    : (Number(s.uiFontSize) || UI_FS_DEFAULT)
  const base = Math.max(9, Math.min(20, Math.round(raw * 2) / 2))
  const sm = Math.max(8, Math.round(base * 0.88 * 2) / 2)
  const lg = Math.round((base + 0.5) * 2) / 2
  return { base, sm, lg }
}

export function applyUiType(s: Settings): void {
  const { base, sm, lg } = uiTypeScale(s)
  const root = document.documentElement.style
  root.setProperty('--ui-fs', `${base}px`)
  root.setProperty('--ui-fs-sm', `${sm}px`)
  root.setProperty('--ui-fs-lg', `${lg}px`)
  // 行高 / 栏高按当前观感取系数：12.5 → 26 / 28 / 34 / 23.5
  root.setProperty('--row-h', `${Math.round(base * 2.08)}px`)
  root.setProperty('--tab-h', `${Math.round(base * 2.24)}px`)
  root.setProperty('--tabbar-h', `${Math.round(base * 2.72)}px`)
  root.setProperty('--term-head-h', `${Math.round(base * 2.24)}px`)
  root.setProperty('--statusbar-h', `${Math.round(sm * 2.18)}px`)
}
