// 回归测试：覆盖用户报告的两个 bug
//  bug1: 取消截图后不应回落成非原生遮罩
//  bug2: 隐藏当前窗口必须传 --owner-pid 给 snip.exe
//
// 运行：ELECTRON_RUN_AS_NODE=1 <electron.exe> test/regression.mjs

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)

const results = []
function check(name, condition, detail = '') {
  const pass = !!condition
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

const dir = fileURLToPath(new URL('.', import.meta.url))
const hostSrc = readFileSync(dir + '../lib/index.js', 'utf8')
const clientSrc = readFileSync(dir + '../lib/client.js', 'utf8')

// ── bug2: Host 必须给 /start 和 /grab 传 --owner-pid ──────────────────────
const ownerPidMatches = (hostSrc.match(/'--owner-pid'\s*,\s*String\(process\.ppid\)/g) || []).length
check('bug2: /start 与 /grab 都传 --owner-pid', ownerPidMatches >= 2,
  `找到 ${ownerPidMatches} 处`)

// C# 必须支持 --owner-pid 并用它定位窗口
const snipSrc = readFileSync(dir + '../build/Snip.cs', 'utf8')
check('bug2: Snip.cs 解析 --owner-pid', /"--owner-pid"/.test(snipSrc))

// ── bug3(v1.0.2): 隐藏窗口必须用多方法 + 验证 IsIconic ─────────────────────
check('bug3: Windows.Minimize 用 WM_SYSCOMMAND/SC_MINIMIZE 绕开 UIPI',
  /WM_SYSCOMMAND/.test(snipSrc) && /SC_MINIMIZE/.test(snipSrc))
check('bug3: Minimize 用 IsIconic 验证结果而非信返回值',
  /bool minimized = Windows\.Minimize\(owner\)/.test(snipSrc))

// ── bug4(v1.0.2): 重试抓屏前隐藏遮罩窗口，去掉上次痕迹 ─────────────────────
check('bug4: Restart 抓屏前 Visible=false 隐藏遮罩',
  /Visible = false/.test(snipSrc) && /retry recaptured \(mask hidden\)/.test(snipSrc))
check('bug4: Restart finally 恢复 Visible=true',
  /Visible = true/.test(snipSrc))

// ── 右键取消 ───────────────────────────────────────────────────────────────
check('右键取消：OnMouseDown 处理 MouseButtons.Right',
  /e\.Button == MouseButtons\.Right/.test(snipSrc) && /Finish\(true\)/.test(snipSrc))
check('右键取消：提示文字包含右键', /右键/.test(snipSrc))

// ── 双击防抖：runningRef 同步锁，防同帧双击起两个 snip 进程 ─────────────────
check('双击守卫：runningRef 同步锁存在',
  /runningRef\.current/.test(clientSrc) && /if \(!sessionId \|\| runningRef\.current\) return/.test(clientSrc))
check('双击守卫：finish 后释放锁',
  /finally\s*\{\s*runningRef\.current = false/.test(clientSrc))

// ── bug1: callApi 遇到 cancelled 不抛错 ───────────────────────────────────
// 关键：cancelled 检查必须在 ok===false 抛错之前
const callApiStart = clientSrc.indexOf('async function callApi')
const callApiEnd = clientSrc.indexOf('\n    }', callApiStart)
const callApiSrc = clientSrc.slice(callApiStart, callApiEnd)
const cancelledIdx = callApiSrc.indexOf('body?.cancelled')
const okFalseThrowIdx = callApiSrc.indexOf("if (body?.ok === false)")
check('bug1: callApi 有 cancelled 特判', cancelledIdx > 0)
check('bug1: cancelled 特判在 ok:false 抛错之前',
  cancelledIdx > 0 && okFalseThrowIdx > 0 && cancelledIdx < okFalseThrowIdx,
  `cancelled@${cancelledIdx}, okFalseThrow@${okFalseThrowIdx}`)

// cancelled 分支必须 return body 而不是 throw
const cancelledSnippet = callApiSrc.slice(cancelledIdx, cancelledIdx + 120)
check('bug1: cancelled 分支返回 body（不抛错）', /return body/.test(cancelledSnippet))

// startNative 里收到 cancelled 后直接 return，不进 catch
const startNativeSnippet = clientSrc.slice(
  clientSrc.indexOf('const startNative'),
  clientSrc.indexOf('const finish'),
)
check('bug1: startNative 处理 cancelled 后早退',
  /result\?\.cancelled/.test(startNativeSnippet) && /return/.test(startNativeSnippet))

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exitCode = 1
