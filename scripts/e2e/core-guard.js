/**
 * core-guard：守住「哪些调用可以交给 Rust 内核」这条边界。
 *
 * 背景：2026-11-30 发现过一次漏判 —— 守卫只查 vaultRoot（从父目录往上找标记），
 * 「加密目录本身」不命中，于是锁定状态下的 fs.list 被内核接管，能绕过锁定列目录。
 *
 * 这条用例把不变式固定下来：
 *   1) ssh:// 远端路径、.bnenc 加密文件、加密目录本身、加密目录内部 —— 一律不许进内核
 *   2) 普通本地路径 —— 允许进内核
 *   3) 对 coreMethods 里的**每一个**方法，上面两条都成立（以后加方法忘加守卫会立刻红）
 *
 * 判定来自 native 侧的 coreEligible()，与请求是否真被转发共用同一段代码，且不依赖内核进程在跑。
 */

const L = (x) => window.__betternotebook.invoke('app.log', { line: 'E2E ' + x }).catch(() => {})
const inv = (m, a) => window.__betternotebook.invoke(m, a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
function check(name, ok, extra) {
  ok ? pass++ : fail++
  L(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`)
}

const VAULT = '/tmp/os2-guard-vault'
const PW = 'guard-pass-1234'

setTimeout(async () => {
  try {
    try { await inv('fs.mkdir', { path: VAULT }) } catch (e) {}
    try { await inv('fs.write', { path: VAULT + '/secret.txt', text: 'guard secret\n' }) } catch (e) {}
    try { await inv('vault.create', { path: VAULT, password: PW, convert: true }) } catch (e) {
      L('INFO vault create: ' + (e && e.message))
    }

    const listPath = { path: VAULT }
    const insidePath = { path: VAULT + '/secret.txt.bnenc' }
    const remotePath = { path: 'ssh://whatever/root' }
    const normalPath = { path: '/tmp' }

    const meta = await inv('core.eligible', { method: 'fs.list', ...normalPath })
    check('normal path is eligible', meta && meta.eligible === true, JSON.stringify(meta))
    const methods = (meta && meta.coreMethods) || ['fs.list']
    L('INFO coreMethods=' + JSON.stringify(methods))

    // 1) 加密目录本身：锁定时绝不能进内核
    for (const m of methods) {
      const r = await inv('core.eligible', { method: m, ...listPath })
      check(`${m} blocked on vault root`, r && r.eligible === false, r && r.reason)
    }
    // 2) 加密目录内部 / .bnenc
    for (const m of methods) {
      const r = await inv('core.eligible', { method: m, ...insidePath })
      check(`${m} blocked inside vault`, r && r.eligible === false, r && r.reason)
    }
    // 3) 远端 ssh://
    for (const m of methods) {
      const r = await inv('core.eligible', { method: m, ...remotePath })
      check(`${m} blocked on remote path`, r && r.eligible === false, r && r.reason)
    }

    // 3.5) 加密目录内部的普通路径（不带 .bnenc）命中的是 vaultRoot 守卫，单独测一遍
    for (const m of methods) {
      const r = await inv('core.eligible', { method: m, path: VAULT + '/sub' })
      check(`${m} blocked on path inside vault`, r && r.eligible === false, r && r.reason)
    }

    // 4) 锁定时真正调用要报「已锁定」，而不是悄悄返回列表
    let errMsg = ''
    try { await inv('fs.list', { path: VAULT }) } catch (e) { errMsg = (e && e.message) || String(e) }
    check('locked vault refuses list', /锁定/.test(errMsg), errMsg)

    // 5) 解锁后走 Swift 解密，读得到明文
    await inv('vault.unlock', { path: VAULT, password: PW })
    const doc = await inv('fs.read', { path: VAULT + '/secret.txt.bnenc' })
    check('unlocked vault read works', /guard secret/.test((doc && doc.text) || ''), JSON.stringify(doc && doc.text))

    // 6) 收尾：还原明文并清掉临时目录
    await inv('vault.remove', { path: VAULT, password: PW })
    const plain = await inv('fs.read', { path: VAULT + '/secret.txt' })
    check('vault.remove restores plaintext', /guard secret/.test((plain && plain.text) || ''))
    await inv('fs.trash', { path: VAULT }).catch(() => {})
  } catch (e) {
    fail++
    L('FAIL exception ' + (e && e.message))
  }

  L(`SUMMARY pass=${pass} fail=${fail}`)
  L('E2E DONE')
}, 1800)
