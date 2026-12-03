// 轻量符号跳转：不跑 LSP，靠“定义形态”的正则 + 现有搜索（本地 fs.search / 远端 remote.grep）做候选筛选。
// 优点：任何仓库、远端仓库都能用；缺点：是启发式，定义形态特殊时会漏。

export interface NavHit {
  path: string
  name: string
  line: number
  preview: string
  remote?: boolean
  profile?: any
  abs?: string
}

const IDENT = /[A-Za-z_$][\w$]*/
const IDENT_TAIL = /[\w$]/

/** 取光标/点击处的标识符（不含前后空白与标点） */
export function identifierAt(lineText: string, col1: number): string {
  if (!lineText) return ''
  let i = Math.min(Math.max(col1 - 1, 0), lineText.length)
  // 点在标识符右侧时往左退一格
  if (i >= lineText.length || !IDENT_TAIL.test(lineText[i])) {
    if (i > 0 && IDENT_TAIL.test(lineText[i - 1])) i -= 1
    else return ''
  }
  let a = i
  let b = i + 1
  while (a > 0 && IDENT_TAIL.test(lineText[a - 1])) a--
  while (b < lineText.length && IDENT_TAIL.test(lineText[b])) b++
  const word = lineText.slice(a, b)
  return IDENT.test(word) ? word : ''
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 该语言里“定义”通常长什么样 */
function defPatterns(ext: string, word: string): RegExp[] {
  const w = esc(word)
  const go = [
    new RegExp(`^\\s*func\\s+(\\([^)]*\\)\\s*)?${w}\\b`),
    new RegExp(`^\\s*type\\s+${w}\\b`),
    new RegExp(`^\\s*(var|const)\\s+${w}\\b`)
  ]
  const ts = [
    new RegExp(`\\b(function|const|let|var|class|interface|type|enum)\\s+${w}\\b`),
    new RegExp(`^\\s*(public|private|protected|static|async|readonly)?\\s*${w}\\s*[(=:]`),
    new RegExp(`\\b${w}\\s*=\\s*(async\\s*)?(\\(|function|class)`)
  ]
  const py = [
    new RegExp(`^\\s*(def|class)\\s+${w}\\b`),
    new RegExp(`^\\s*${w}\\s*=`)
  ]
  const yaml = [new RegExp(`^\\s*${w}\\s*:`), new RegExp(`^\\s*-\\s*${w}\\s*:`)]
  const generic = [
    new RegExp(`\\b(def|func|fn|class|struct|interface|enum|type|const|let|var|function|module)\\s+${w}\\b`),
    new RegExp(`^\\s*${w}\\s*[:=]`)
  ]
  switch (ext) {
    case 'go': return go.concat(generic)
    case 'ts': case 'tsx': case 'js': case 'jsx': case 'mjs': case 'cjs': case 'vue': return ts.concat(generic)
    case 'py': return py.concat(generic)
    case 'yaml': case 'yml': case 'json': return yaml.concat(generic)
    case 'rs': return [new RegExp(`\\b(fn|struct|enum|trait|impl|const|static|type|mod)\\s+${w}\\b`)].concat(generic)
    case 'java': case 'kt': case 'cs': return [new RegExp(`\\b(class|interface|enum|record|void|fun|def)\\s+${w}\\b`)].concat(ts)
    default: return generic
  }
}

/** 只在“定义形态”的行里挑候选 */
export function pickDefinitions(hits: NavHit[], ext: string, word: string): NavHit[] {
  const pats = defPatterns(ext, word)
  return hits.filter((h) => pats.some((re) => re.test(h.preview || '')))
}

/** 引用：整词出现（排除定义行由调用方决定，这里保留全部，显示时标注） */
export function pickReferences(hits: NavHit[], word: string): NavHit[] {
  const re = new RegExp(`(^|[^\\w$])${esc(word)}([^\\w$]|$)`)
  return hits.filter((h) => re.test(h.preview || ''))
}

/** 同一文件优先，其次行号靠前的排前面 */
export function sortHits(hits: NavHit[], preferPath?: string): NavHit[] {
  return hits.slice().sort((a, b) => {
    const pa = preferPath && a.path === preferPath ? 0 : 1
    const pb = preferPath && b.path === preferPath ? 0 : 1
    if (pa !== pb) return pa - pb
    if (a.path !== b.path) return a.path.localeCompare(b.path)
    return a.line - b.line
  })
}
