import { el, clear } from '../lib/dom'
import { invoke } from '../lib/bridge'
import * as S from '../lib/store'
import { openSheet, openPalette, toast, prompt, type PaletteItem } from './overlays'
import { THEMES, ICON_SETS, applyTheme } from './theme'
import { ctx } from '../lib/ctx'
import { TERM_FONTS, applyTerminalFont, applyTerminalTheme } from './terminal'
import { applyUiType, UI_FS_DEFAULT } from '../lib/uitype'
import { setSelectDelims, DEFAULT_SELECT_DELIMS } from '../editor/lineselect'

export function themePalette(): void {
  const items: PaletteItem[] = THEMES.map((t) => ({
    id: t.id,
    label: t.name,
    sub: t.dark ? '深色' : '浅色',
    icon: t.dark ? 'moon' : 'sun',
    run: () => {
      S.state.settings.theme = t.id
      S.state.settings.themeChosen = true
      if (S.state.settings.uiFontSize == null) applyUiType(S.state.settings)
      applyTheme(t.id, S.state.settings.iconSet)
      applyTerminalTheme()
      S.saveSettings()
      ctx.editor?.applySettings()
      S.emit('active')
      toast(`主题：${t.name}`, 1200)
    }
  }))
  openPalette({ placeholder: '选择主题…', items, emptyText: '没有找到主题' })
}

export function openShortcuts(): void {
  openSheet('快捷键', (body, close) => {
    const list: [string, string][] = [
      ['⌘O', '添加文件夹'],
      ['⌘P', '快速打开文件'],
      ['⌘⇧F', '全局搜索（文件名 + 内容）'],
      ['⌘F', '在当前文档内搜索'],
      ['⌘K', '命令面板'],
      ['⌘S / ⇧⌘S', '保存 / 另存为'],
      ['⌘W / ⇧⌘W', '关闭标签页 / 关闭窗口'],
      ['⌘E', '切换 编辑 / 对比 / 预览'],
      ['⌘B', '显示 / 隐藏侧边栏'],
      ['⌘N', '新建临时文件'],
      ['⌘⇧A', '打开 / 关闭 AI 助手'],
      ['⌘,', '设置'],
      ['⌘+ / ⌘- / ⌘0', '放大 / 缩小 / 重置字号'],
      ['⌃⌘F', '进入全屏'],
      ['⌘C / ⌘X / ⌘V', '文件树内 复制 / 剪切 / 粘贴'],
      ['⌘⇧B', '打开 / 关闭文件浏览'],
      ['⌘\\', '文件浏览：单栏 / 双栏'],
      ['⌥⌘N', '全局呼出 / 隐藏窗口（任何应用下都可用）']
    ]
    for (const [key, label] of list) {
      body.append(el('div', { class: 'sheet-row' },
        el('div', { class: 'lbl' }, label),
        el('kbd', { class: 'key' }, key)))
    }
    const done = el('button', { class: 'primary' }, '完成')
    done.addEventListener('click', () => close())
    body.append(el('div', { class: 'sheet-actions' }, done))
  }, 470)
}

export function openSettings(): void {
  openSheet('设置', (body, close) => {
    const s = S.state.settings
    // 设置项越来越多，按用途分组：外观 / 编辑器 / 终端 / AI / 其他
    const tabBar = el('div', { class: 'settings-tabs' })
    const paneHost = el('div', { class: 'settings-panes' })
    body.append(tabBar, paneHost)
    const panes: Array<{ id: string; label: string; pane: HTMLElement; btn: HTMLElement }> = []
    const paneById = new Map<string, HTMLElement>()
    const mkPane = (id: string, label: string): HTMLElement => {
      const pane = el('div', { class: 'settings-pane', style: { display: 'none' } })
      paneHost.append(pane)
      const btn = el('button', { class: 'settings-tab' }, label)
      btn.addEventListener('click', () => showPane(id))
      tabBar.append(btn)
      panes.push({ id, label, pane, btn })
      paneById.set(id, pane)
      return pane
    }
    let cur: HTMLElement
    const showPane = (id: string) => {
      for (const p of panes) {
        const on = p.id === id
        p.pane.style.display = on ? '' : 'none'
        p.btn.classList.toggle('active', on)
      }
    }
    const row = (label: string, hint: string, control: HTMLElement) => {
      const left = el('div', {}, el('div', { class: 'lbl' }, label), hint ? el('div', { class: 'hint' }, hint) : null)
      cur.append(el('div', { class: 'sheet-row' }, left, control))
    }
    cur = mkPane('look', '外观')

    const themeBtn = el('button', { class: 'ghost' }, THEMES.find((t) => t.id === s.theme)?.name ?? s.theme)
    themeBtn.addEventListener('click', () => { close(); themePalette() })
    row('外观主题', `${THEMES.length} 套主题随时切换；没选过时跟随系统深浅色`, themeBtn)

    const iconBtn = el('button', { class: 'ghost' }, ICON_SETS.find((i) => i.id === s.iconSet)?.name ?? '跟随主题')
    iconBtn.addEventListener('click', () => {
      close()
      openPalette({
        placeholder: '选择图标配色…',
        items: ICON_SETS.map((i) => ({
          id: i.id, label: i.name, sub: i.hint, icon: 'file',
          run: () => {
            s.iconSet = i.id
            S.saveSettings()
            applyTheme(s.theme, i.id)
            applyTerminalTheme()
            ctx.editor?.applySettings()
            S.emit('active')
            toast(`图标：${i.name}`, 1200)
          }
        }))
      })
    })
    row('文件图标', '独立于主题的图标配色', iconBtn)

    const range = el('input', { type: 'range', min: '10', max: '22', step: '1', value: String(s.fontSize) })
    const val = el('span', { class: 'val' }, `${s.fontSize}px`)
    const rangeWrap = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, range, val)
    range.addEventListener('input', () => {
      s.fontSize = Number(range.value)
      val.textContent = `${s.fontSize}px`
      // 两个地方都要更新：编辑器宿主 + 根节点（预览/终端等读同一变量）
      ctx.ui?.editorHost.style.setProperty('--editor-font-size', `${s.fontSize}px`)
      document.documentElement.style.setProperty('--editor-font-size', `${s.fontSize}px`)
      applyUiType(s)
      S.saveSettings()
    })
    row('编辑字号', '编辑与 Markdown 预览', rangeWrap)

    // ---- 界面字号（标签页 / 侧栏 / 状态栏） ----
    const uiSize = Number(s.uiFontSize) || UI_FS_DEFAULT
    const uiRange = el('input', { type: 'range', min: '10', max: '18', step: '0.5', value: String(uiSize) })
    const uiVal = el('span', { class: 'val' }, `${uiSize}px`)
    const uiWrap = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, uiRange, uiVal)
    uiRange.disabled = !!s.uiFollowContent
    uiRange.addEventListener('input', () => {
      s.uiFontSize = Number(uiRange.value)
      uiVal.textContent = `${s.uiFontSize}px`
      applyUiType(s)
      S.saveSettings()
    })
    row('界面字号', '标签页、侧栏、状态栏等界面文字', uiWrap)

    const followBox = el('input', { type: 'checkbox' })
    followBox.checked = !!s.uiFollowContent
    followBox.addEventListener('change', () => {
      s.uiFollowContent = followBox.checked
      uiRange.disabled = followBox.checked
      applyUiType(s)
      S.saveSettings()
    })
    row('跟随内容字号', `界面字号随编辑字号等比缩放（内容 ${s.fontSize} ↔ 界面 ${Math.round((s.fontSize / 1.2) * 10) / 10}px）`, followBox)

    // ---- 终端（字号 / 字体 / 默认目录） ----
    cur = mkPane('term', '终端')
    const termSize = Number(s.termFontSize) || 13
    const termRange = el('input', { type: 'range', min: '9', max: '22', step: '1', value: String(termSize) })
    const termVal = el('span', { class: 'val' }, `${termSize}px`)
    const termWrap = el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } }, termRange, termVal)
    termRange.addEventListener('input', () => {
      s.termFontSize = Number(termRange.value)
      termVal.textContent = `${s.termFontSize}px`
      S.saveSettings()
      applyTerminalFont()
    })
    row('终端字号', '本地与 SSH 终端，立即生效', termWrap)

    const fontSel = el('select', { class: 'opt-select' }) as HTMLSelectElement
    for (const f of TERM_FONTS) {
      fontSel.append(el('option', { value: f.id, selected: (s.termFontFamily ?? '') === f.id ? 'selected' : undefined }, f.label))
    }
    fontSel.addEventListener('change', () => {
      s.termFontFamily = fontSel.value
      S.saveSettings()
      applyTerminalFont()
    })
    row('终端字体', '需要系统里装了该字体，否则自动回退', fontSel)

    // ---- 编辑器 ----
    cur = mkPane('edit', '编辑器')
    const mkToggle = (key: 'lineWrap' | 'autoSave' | 'showHidden', onChange?: () => void) => {
      const cb = el('input', { type: 'checkbox' })
      cb.checked = !!s[key]
      cb.addEventListener('change', () => {
        ;(s as any)[key] = cb.checked
        S.saveSettings()
        onChange?.()
      })
      return cb
    }

    row('自动换行', '长行在编辑器中折行显示', mkToggle('lineWrap', () => ctx.editor?.setWrap(s.lineWrap)))
    row('自动保存', '停止输入后自动写回磁盘', mkToggle('autoSave'))
    row('显示隐藏文件', '在文件树中显示以 . 开头的文件', mkToggle('showHidden', () => ctx.sidebar?.refresh()))

    // 双击选词的分隔符：默认空格、冒号与常见标点
    const delimInput = el('input', { class: 'opt-input', type: 'text', value: s.selectDelims ?? DEFAULT_SELECT_DELIMS, placeholder: DEFAULT_SELECT_DELIMS })
    delimInput.title = '双击时遇到这些字符就断开；留空恢复默认'
    delimInput.addEventListener('input', () => {
      s.selectDelims = delimInput.value
      setSelectDelims(delimInput.value || DEFAULT_SELECT_DELIMS)
      S.saveSettings()
    })
    row('双击选中分隔符', '双击选词时遇到这些字符就断开（默认：空格、冒号、常见标点）', delimInput)

    const localDirBtn = el('button', { class: 'ghost' }, s.localCwd || '用户主目录（~）')
    localDirBtn.title = s.localCwd || '点击选择本地终端的默认启动目录'
    localDirBtn.addEventListener('click', async () => {
      const p = await invoke<string | null>('ui.openFolder').catch(() => null)
      if (!p) return
      s.localCwd = p
      S.saveSettings()
      localDirBtn.textContent = p
      localDirBtn.title = p
    })
    const resetDir = el('button', { class: 'ghost' }, '默认')
    resetDir.title = '恢复为用户主目录'
    resetDir.addEventListener('click', () => {
      s.localCwd = ''
      S.saveSettings()
      localDirBtn.textContent = '用户主目录（~）'
      localDirBtn.title = '点击选择本地终端的默认启动目录'
    })
    cur = paneById.get('term') ?? mkPane('term', '终端')
    row('本地终端目录', '新开本地终端时的起始目录', el('div', { style: { display: 'flex', gap: '6px' } }, localDirBtn, resetDir))

    cur = mkPane('ai', 'AI 助手')
    const aiUrlBtn = el('button', { class: 'ghost' }, s.aiBaseUrl || 'https://api.deepseek.com')
    aiUrlBtn.addEventListener('click', async () => {
      const v = await prompt({ title: 'API 地址', label: '兼容 OpenAI 格式的接口地址', value: s.aiBaseUrl })
      if (v) { s.aiBaseUrl = v.trim(); S.saveSettings(); aiUrlBtn.textContent = s.aiBaseUrl }
    })
    row('API 地址', '默认 DeepSeek，也可填其他兼容服务', aiUrlBtn)

    const aiModelBtn = el('button', { class: 'ghost' }, s.aiModel || 'deepseek-flash')
    aiModelBtn.addEventListener('click', () => {
      openPalette({
        placeholder: '选择模型…',
        items: [
          { id: 'deepseek-flash', label: 'deepseek-flash', sub: '默认 · 快且便宜', icon: 'sparkles',
            run: () => pickModel('deepseek-flash') },
          { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro', sub: '更强，适合长文推理', icon: 'sparkles',
            run: () => pickModel('deepseek-v4-pro') },
          { id: 'custom', label: '自定义…', sub: '填其他兼容服务商的模型名', icon: 'pencil',
            run: async () => {
              const v = await prompt({ title: '模型', label: '模型名称', value: s.aiModel })
              if (v) pickModel(v.trim())
            } }
        ]
      })
    })
    const pickModel = (m: string) => {
      s.aiModel = m
      S.saveSettings()
      aiModelBtn.textContent = m
      ctx.aiPanel.refreshMeta()
      toast(`模型：${m}`, 1200)
    }
    row('模型', '', aiModelBtn)

    const keyBtn = el('button', { class: 'ghost' }, '设置密钥…')
    invoke<boolean>('ai.hasKey').then((has) => { if (has) keyBtn.textContent = '已配置 · 更换…' }).catch(() => {})
    keyBtn.addEventListener('click', async () => {
      const v = await prompt({ title: 'API Key', label: '保存在本地，仅本人可读（0600）', password: true, placeholder: 'sk-…' })
      if (v !== null) {
        await invoke('ai.setKey', { key: v.trim() }).catch(() => {})
        keyBtn.textContent = v.trim() ? '已配置 · 更换…' : '设置密钥…'
        toast(v.trim() ? '密钥已保存' : '已清除密钥')
      }
    })
    row('API Key', '存在配置目录，不在笔记里，也不进日志', keyBtn)

    const testBtn = el('button', { class: 'ghost' }, '测试连接')
    testBtn.addEventListener('click', async () => {
      testBtn.textContent = '测试中…'
      const res = await invoke<{ ok: boolean; message: string }>('ai.test', {
        baseURL: s.aiBaseUrl, model: s.aiModel
      }).catch((e) => ({ ok: false, message: String(e?.message ?? e) }))
      testBtn.textContent = '测试连接'
      toast(res.ok ? '连接成功' : `失败：${res.message}`, 3500)
    })
    row('连接测试', '', testBtn)

    cur = mkPane('misc', '其他')
    const keysBtn = el('button', { class: 'ghost' }, '查看快捷键…')
    keysBtn.addEventListener('click', () => { close(); openShortcuts() })
    row('快捷键', '所有可用的键盘组合', keysBtn)

    showPane('look')
    const done = el('button', { class: 'primary' }, '完成')
    done.addEventListener('click', () => close())
    body.append(el('div', { class: 'sheet-actions' }, done))
  })
}
