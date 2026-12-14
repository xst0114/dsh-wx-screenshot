// Host 端到端测试：用最小 mock ctx 激活插件，捕获 webServer 路由，
// 直接调用 /status、/grab、/file、/preview，验证编译缓存 + 抓屏 + 文件服务。
// 不依赖 DSH 重启。
//
// 运行（需用 Electron 的 node 模式，因为环境里普通 node 不可用）：
//   ELECTRON_RUN_AS_NODE=1 <electron.exe> test/host.test.mjs

import { createRequire } from 'node:module'
import { Writable } from 'node:stream'
const require = createRequire(import.meta.url)

import { apply, ROUTE_PREFIX, resolveShotDir, ensureExe, isTrusted, readPngSize } from '../lib/index.js'

const results = []
function check(name, condition, detail = '') {
  const pass = !!condition
  results.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

// ── mock ctx ───────────────────────────────────────────────────────────────
let capturedHandler = null
const webServer = {
  register(route) {
    if (route.path === ROUTE_PREFIX) capturedHandler = route.handler
    return () => {}
  },
}

const noopEffect = (fn) => () => {}
const sctx = { webServer, effect: noopEffect }
const ctx = {
  inject(names, fn) {
    fn(sctx)
  },
  effect(fn) {
    // 不执行后台任务，避免测试期间触发清理；显式测试时再单独调用。
    return () => {}
  },
}

apply(ctx)
check('路由已注册', typeof capturedHandler === 'function')

// ── mock req/res ───────────────────────────────────────────────────────────
function makeRes() {
  const chunks = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk))
      cb()
    },
  })
  stream.statusCode = 0
  stream.headers = {}
  stream.body = Buffer.alloc(0)
  stream.writeHead = function (code, headers) {
    this.statusCode = code
    this.headers = headers || {}
  }
  const originalEnd = stream.end.bind(stream)
  stream.end = function (chunk) {
    if (chunk) chunks.push(Buffer.from(chunk))
    this.body = Buffer.concat(chunks)
    return originalEnd()
  }
  return stream
}

function makeReq(method, pathname, bodyObj) {
  const body = bodyObj ? JSON.stringify(bodyObj) : ''
  return {
    method,
    url: pathname,
    headers: {
      host: '127.0.0.1:7860',
      'sec-fetch-site': 'same-origin',
      origin: 'http://127.0.0.1:7860',
      'content-type': 'application/json',
    },
    async *[Symbol.asyncIterator]() {
      if (body) yield Buffer.from(body)
    },
  }
}

async function call(method, pathname, bodyObj) {
  const req = makeReq(method, pathname, bodyObj)
  const res = makeRes()
  await capturedHandler(req, res)
  let json = null
  try {
    json = JSON.parse(res.body.toString('utf8'))
  } catch {
    // binary (PNG)
  }
  return { res, json }
}

function jsonBody(data) {
  const body = JSON.stringify(data)
  return Buffer.from(body)
}

// ── tests ──────────────────────────────────────────────────────────────────

check('trust fence: 回环同源通过', isTrusted(makeReq('GET', '/')))
{
  const evil = makeReq('GET', '/')
  evil.headers.host = 'evil.example.com'
  check('trust fence: 非回环拒绝', !isTrusted(evil))
}

const ready = await ensureExe()
check('snip.exe 编译/缓存可用', ready)

{
  const { res, json } = await call('GET', `${ROUTE_PREFIX}/status`)
  check('GET /status', res.statusCode === 200 && json?.ready === true, `status=${res.statusCode}`)
}

let grabId = null
{
  const { res, json } = await call('POST', `${ROUTE_PREFIX}/grab`, { hideWindow: false })
  grabId = json?.id
  check('POST /grab（无界面抓屏）', res.statusCode === 200 && json?.ok === true && json?.width > 0,
    `status=${res.statusCode} size=${json?.width}x${json?.height} err=${json?.error || ''}`)
}

if (grabId) {
  const pngUrl = `${ROUTE_PREFIX}/preview?id=${grabId}`
  const { res } = await call('GET', pngUrl)
  let size = null
  try {
    size = await readPngSize(require('node:path').join(resolveShotDir(), `.grab-${grabId}.png`))
  } catch (e) {
    size = { error: e.message }
  }
  check('GET /preview 返回 PNG', res.statusCode === 200 && res.headers['content-type'] === 'image/png' && size?.width > 0,
    `status=${res.statusCode} bytes=${res.body.length} png=${JSON.stringify(size)}`)
}

{
  const { res, json } = await call('POST', `${ROUTE_PREFIX}/grab`, { hideWindow: false })
  const id = json?.id
  const crop = await call('POST', `${ROUTE_PREFIX}/crop`, {
    id,
    rect: { x: 100, y: 100, w: 300, h: 200 },
    stage: { w: json.width, h: json.height },
  })
  check('POST /crop（物理像素裁剪）', crop.res.statusCode === 200 && crop.json?.ok === true && crop.json?.width === 300,
    `status=${crop.res.statusCode} w=${crop.json?.width} err=${crop.json?.error || ''}`)

  const file = await call('GET', `${ROUTE_PREFIX}/file?id=${crop.json?.id}`)
  check('GET /file 返回裁剪 PNG', file.res.statusCode === 200 && file.res.headers['content-type'] === 'image/png' && file.res.body.length > 0,
    `status=${file.res.statusCode} bytes=${file.res.body.length}`)
}

{
  const { res, json } = await call('GET', `${ROUTE_PREFIX}/file?id=not-a-uuid`)
  check('无效 id 被拒绝', res.statusCode === 400, `status=${res.statusCode}`)
}

// ── bug1 回归：真实取消路径必须返回 cancelled，而不是抛错 ──────────────────
// 用户取消 → snip 写 {ok:false,cancelled:true} + exit 2 → Host 返回 cancelled。
// 客户端收到后应早退，绝不触发 /grab 回落。
process.env.DSH_WXSHOT_CANCEL_TEST = '1'
{
  const { res, json } = await call('POST', `${ROUTE_PREFIX}/start`, { hideWindow: false })
  check('bug1: /start 取消返回 cancelled（非错误）',
    res.statusCode === 200 && json?.ok === false && json?.cancelled === true,
    `status=${res.statusCode} body=${JSON.stringify(json)}`)
}
delete process.env.DSH_WXSHOT_CANCEL_TEST

// ── /start 成功路径：原生遮罩确认后返回可下载的裁剪 PNG ────────────────────
process.env.DSH_WXSHOT_CONFIRM_TEST = '1'
{
  const { res, json } = await call('POST', `${ROUTE_PREFIX}/start`, { hideWindow: false })
  const ok = res.statusCode === 200 && json?.ok === true && json?.width === 400 && json?.height === 300
  check('/start 确认返回裁剪 PNG', ok,
    `status=${res.statusCode} size=${json?.width}x${json?.height} err=${json?.error || ''}`)

  if (json?.id) {
    const file = await call('GET', `${ROUTE_PREFIX}/file?id=${json.id}`)
    check('/start 产物可从 /file 下载',
      file.res.statusCode === 200 && file.res.headers['content-type'] === 'image/png' && file.res.body.length > 0,
      `bytes=${file.res.body.length}`)
  }
}
delete process.env.DSH_WXSHOT_CONFIRM_TEST

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length) process.exitCode = 1
