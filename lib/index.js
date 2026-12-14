// dsh-wx-screenshot — Host half.
//
// Owns the native snip process and the HTTP routes the browser half uses.
//
//   POST /start   launch snip.exe (full-screen WeChat-style mask), wait for
//                 the crop, and return it as a downloadable PNG.
//   POST /grab    fallback only: headless full-screen grab for the browser mask.
//   POST /crop    fallback only: crop a display-space selection via snip.exe.
//   GET  /file    the cropped PNG, consumed by the client as a draft attachment.
//   GET  /preview the fallback frame.
//
// snip.exe is compiled once from build/Snip.cs with the in-box .NET Framework
// compiler and cached in build/. No SDK, no NuGet, no resident process.
//
// Crash safety: before minimizing the owner, snip.exe writes a .hwnd marker.
// Normal exit restores the window and clears the marker. If the process dies,
// this host restores from the marker on the next request or at startup.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-wx-screenshot'
export const inject = ['webServer']

export const ROUTE_PREFIX = '/api/wxshot'

const SOURCE_PATH = fileURLToPath(new URL('../build/Snip.cs', import.meta.url))
const EXE_PATH = fileURLToPath(new URL('../build/snip.exe', import.meta.url))
const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
]

const SNIP_TIMEOUT_MS = 5 * 60 * 1000 // a human may take their time framing
const FALLBACK_TIMEOUT_MS = 20_000
const COMPILE_TIMEOUT_MS = 30_000
const TEMP_TTL_MS = 30 * 60 * 1000
const SWEEP_INTERVAL_MS = 10 * 60 * 1000
const MAX_BODY_BYTES = 16 * 1024

const CAPTURE_FILE = /^\.grab-[0-9a-f-]{36}\.png$/
const SHOT_FILE = /^shot-[0-9a-f-]{36}\.png$/

let compilePromise = null
let lastSweep = 0

/** Cache directory for transport files, kept out of uploads/. */
export function resolveShotDir(env = process.env) {
  const explicit = env.DSH_WXSHOT_DIR?.trim()
  if (explicit) return resolve(explicit)
  const home = env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(join(home, 'cache', 'dsh-wx-screenshot'))
}

function capPath(dir, id) {
  return join(dir, `.grab-${id}.png`)
}

function shotPath(dir, id) {
  return join(dir, `shot-${id}.png`)
}

function resultPath(dir, id) {
  return join(dir, `.res-${id}.json`)
}

function markerPath(dir, id) {
  return join(dir, `.grab-${id}.png.hwnd`)
}

const isUuid = (v) => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

function header(headers, key) {
  const value = headers?.[key]
  return typeof value === 'string' ? value : undefined
}

function isLoopback(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' &&
    parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/** Local-only trust fence: loopback host, no cross-site navigation. */
export function isTrusted(req) {
  const host = header(req.headers, 'host')
  if (host === undefined) return false
  let url
  try {
    url = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopback(url.hostname)) return false
  if (url.host !== host.toLowerCase()) return false
  if (header(req.headers, 'sec-fetch-site') === 'cross-site') return false
  const origin = header(req.headers, 'origin')
  if (origin === undefined) return true
  try {
    return new URL(origin).host === url.host
  } catch {
    return false
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function methodNotAllowed(res, methods) {
  res.writeHead(405, { allow: methods.join(', '), 'content-length': 0 })
  res.end()
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, '请求体必须是 JSON 对象')
  }
  return value
}

/**
 * Read a PNG's IHDR width/height without decoding the image.
 */
export async function readPngSize(file) {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(24)
    const { bytesRead } = await handle.read(buffer, 0, 24, 0)
    if (bytesRead < 24 || buffer.toString('ascii', 1, 4) !== 'PNG') {
      throw new Error('不是有效的 PNG 文件')
    }
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  } finally {
    await handle.close()
  }
}

/**
 * Compile Snip.cs once, caching the exe. Concurrent callers share a promise.
 * Returns true when the exe is ready; never throws.
 */
export async function ensureExe() {
  if (compilePromise) return compilePromise
  compilePromise = (async () => {
    try {
      const src = await stat(SOURCE_PATH)
      let exe
      try {
        exe = await stat(EXE_PATH)
      } catch {
        exe = null
      }
      if (exe && exe.size > 0 && exe.mtimeMs >= src.mtimeMs) return true

      const csc = CSC_CANDIDATES.find((p) => {
        try {
          return existsSync(p)
        } catch {
          return false
        }
      })
      if (!csc) throw new Error('找不到 .NET Framework 编译器 csc.exe')

      // The old exe may be locked by a dying process; rename it aside first.
      let staged = EXE_PATH
      if (exe) {
        staged = EXE_PATH + '.new'
        await unlink(staged).catch(() => {})
      }

      const code = await new Promise((resolvePromise) => {
        const child = spawn(csc, [
          '/nologo',
          '/target:winexe',
          `/out:${staged}`,
          '/r:System.Windows.Forms.dll',
          '/r:System.Drawing.dll',
          '/optimize+',
          SOURCE_PATH,
        ], { windowsHide: true, stdio: 'ignore' })
        const timer = setTimeout(() => child.kill(), COMPILE_TIMEOUT_MS)
        let done = false
        const finish = (v) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolvePromise(v)
        }
        child.on('error', () => finish(-1))
        child.on('exit', (c) => finish(c))
      })

      if (code !== 0) throw new Error(`编译 snip.exe 失败（退出码 ${code}）`)
      const info = await stat(staged)
      if (info.size <= 0) throw new Error('编译出的 snip.exe 为空')
      if (staged !== EXE_PATH) {
        await unlink(EXE_PATH).catch(() => {})
        await rename(staged, EXE_PATH)
      }
      return true
    } catch (error) {
      console.warn('[dsh-wx-screenshot] exe 不可用', error)
      return false
    } finally {
      // Allow a later retry if compilation failed; a cached success stays cached.
      // (We clear only on failure so a successful build is not rechecked every call.)
    }
  })()
  const ok = await compilePromise
  if (!ok) compilePromise = null
  return ok
}

/** A previous run may have died while the owner window was minimized. */
async function recoverStaleMarkers(dir) {
  let entries
  try {
    entries = await readdir(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.endsWith('.hwnd')) continue
    const marker = join(dir, entry)
    let hwnd
    try {
      hwnd = (await readFile(marker, 'utf8')).trim()
    } catch {
      continue
    }
    if (/^\d+$/.test(hwnd)) {
      try {
        await runSnip(['--restore', hwnd], FALLBACK_TIMEOUT_MS)
      } catch {
        // The window may already be closed; the marker still gets cleared.
      }
    }
    await unlink(marker).catch(() => {})
  }
}

async function sweep(dir) {
  try {
    await mkdir(dir, { recursive: true })
    await recoverStaleMarkers(dir)
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!CAPTURE_FILE.test(entry.name) && !SHOT_FILE.test(entry.name) &&
          !entry.name.startsWith('.res-')) continue
      const file = join(dir, entry.name)
      try {
        const info = await stat(file)
        if (Date.now() - info.mtimeMs > TEMP_TTL_MS) await unlink(file)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
  } catch (error) {
    console.warn('[dsh-wx-screenshot] 清理失败', error)
  }
}

function maybeSweep(dir) {
  if (Date.now() - lastSweep < SWEEP_INTERVAL_MS) return
  lastSweep = Date.now()
  void sweep(dir)
}

/**
 * Spawn snip.exe and resolve when it exits. We use the process exit event,
 * not stdout: this is a GUI-subsystem exe with no console.
 */
function runSnip(args, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(EXE_PATH, args, { windowsHide: true, stdio: 'ignore' })
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(rejectPromise, new Error('截图进程超时'))
    }, timeoutMs)
    child.on('error', (error) => finish(rejectPromise, error))
    child.on('exit', (code) => finish(resolvePromise, code ?? 1))
  })
}

async function waitResult(file, timeoutMs, childExit) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, 'utf8')
      if (text.trim()) return JSON.parse(text)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    // If the child already exited, one final read is enough.
    if (childExit.done) {
      try {
        const text = await readFile(file, 'utf8')
        return JSON.parse(text)
      } catch {
        throw new Error('截图进程没有返回结果')
      }
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error('等待截图结果超时')
}

function stampName() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `screenshot-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`
}

async function servePng(res, file) {
  let info
  try {
    info = await stat(file)
  } catch {
    throw new HttpError(404, '截图不存在或已过期')
  }
  if (!info.isFile()) throw new HttpError(404, '截图不存在或已过期')
  res.writeHead(200, {
    'content-type': 'image/png',
    'content-length': info.size,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(file)
    stream.on('error', rejectPromise)
    stream.on('end', resolvePromise)
    res.on('close', resolvePromise)
    stream.pipe(res)
  })
}

function toPhysicalRect(rect, stage, image) {
  if (![stage?.w, stage?.h].every((v) => Number.isFinite(v) && v > 0)) return null
  if (![image?.width, image?.height].every((v) => Number.isFinite(v) && v > 0)) return null
  if (![rect?.x, rect?.y, rect?.w, rect?.h].every(Number.isFinite)) return null
  if (rect.w < 1 || rect.h < 1) return null
  const rx = image.width / stage.w
  const ry = image.height / stage.h
  const clamp = (min, max, v) => Math.max(min, Math.min(max, v))
  const x = clamp(0, image.width - 1, Math.round(rect.x * rx))
  const y = clamp(0, image.height - 1, Math.round(rect.y * ry))
  const w = clamp(1, image.width - x, Math.round(rect.w * rx))
  const h = clamp(1, image.height - y, Math.round(rect.h * ry))
  return { x, y, w, h }
}

// ── routes ─────────────────────────────────────────────────────────────────

async function handleStart(req, res) {
  const body = await readJson(req)
  const hideWindow = body.hideWindow !== false // default on, like WeChat
  const dir = resolveShotDir()
  await mkdir(dir, { recursive: true })
  maybeSweep(dir)

  if (!(await ensureExe())) {
    throw new HttpError(503, '截图组件不可用（原生遮罩编译失败）')
  }

  const id = randomUUID()
  const out = shotPath(dir, id)
  const resFile = resultPath(dir, id)
  const marker = markerPath(dir, id)
  await unlink(out).catch(() => {})
  await unlink(resFile).catch(() => {})
  await unlink(marker).catch(() => {})

  const args = [
    '--out', out,
    '--result', resFile,
    '--marker', marker,
    '--owner-pid', String(process.ppid),
    '--delay', '220',
  ]
  if (!hideWindow) args.push('--no-minimize')
  // Test-only hooks: drive the native mask without a human, to exercise the
  // cancel / confirm paths end-to-end. Never set in normal use.
  if (process.env.DSH_WXSHOT_CANCEL_TEST === '1') args.push('--cancel-test')
  if (process.env.DSH_WXSHOT_CONFIRM_TEST === '1') {
    args.push('--no-minimize', '--ui-test', '100,100,400,300,200')
  }

  const exit = { done: false }
  try {
    await runSnip(args, SNIP_TIMEOUT_MS)
    exit.done = true
  } catch (error) {
    exit.done = true
    // The child may still have written a result; try to read it below.
    console.warn('[dsh-wx-screenshot] snip 进程异常', error)
  }

  let result
  try {
    result = await waitResult(resFile, 5000, exit)
  } catch (error) {
    // If a marker survives, the owner window may still be minimized.
    await recoverMarker(marker)
    throw error
  } finally {
    await unlink(resFile).catch(() => {})
  }

  if (!result?.ok) {
    if (result?.error) throw new HttpError(400, result.error)
    await recoverMarker(marker)
    // User cancelled (exit code 2) — a benign outcome the client handles.
    return sendJson(res, 200, { ok: false, cancelled: true })
  }

  // A surviving marker means snip died before restoring the window.
  await recoverMarker(marker)

  const info = await readPngSize(out)
  sendJson(res, 200, {
    ok: true,
    id,
    name: stampName(),
    bytes: (await stat(out)).size,
    width: info.width,
    height: info.height,
    url: `${ROUTE_PREFIX}/file?id=${id}`,
  })
}

async function recoverMarker(marker) {
  let text
  try {
    text = await readFile(marker, 'utf8')
  } catch {
    return
  }
  const hwnd = text.trim()
  if (/^\d+$/.test(hwnd)) {
    try {
      await runSnip(['--restore', hwnd], FALLBACK_TIMEOUT_MS)
    } catch {
      // Nothing more we can do for a closed window.
    }
  }
  await unlink(marker).catch(() => {})
}

async function handleGrab(req, res) {
  const body = await readJson(req)
  const hideWindow = body.hideWindow !== false
  const dir = resolveShotDir()
  await mkdir(dir, { recursive: true })
  maybeSweep(dir)

  if (!(await ensureExe())) {
    throw new HttpError(503, '截图组件不可用（原生遮罩编译失败）')
  }

  const id = randomUUID()
  const cap = capPath(dir, id)
  const resFile = resultPath(dir, id)
  const marker = markerPath(dir, id)
  await unlink(cap).catch(() => {})
  await unlink(resFile).catch(() => {})
  await unlink(marker).catch(() => {})

  const args = [
    '--grab', '--out', cap, '--result', resFile, '--marker', marker,
    '--owner-pid', String(process.ppid), '--delay', '220',
  ]
  if (!hideWindow) args.push('--no-minimize')

  let exitCode = 1
  try {
    exitCode = await runSnip(args, FALLBACK_TIMEOUT_MS)
  } catch (error) {
    console.warn('[dsh-wx-screenshot] grab 失败', error)
  }
  const result = await waitResult(resFile, 3000, { done: true })
  await unlink(resFile).catch(() => {})
  if (!result?.ok) throw new HttpError(400, result?.error || '抓屏失败')
  await recoverMarker(marker)

  sendJson(res, 200, {
    ok: true,
    id,
    width: result.width,
    height: result.height,
    url: `${ROUTE_PREFIX}/preview?id=${id}`,
  })
}

async function handleCrop(req, res) {
  const body = await readJson(req)
  const id = body.id
  if (!isUuid(id)) throw new HttpError(400, '截图编号无效')

  const { rect, stage } = body
  const dir = resolveShotDir()
  const source = capPath(dir, id)
  let image
  try {
    image = await readPngSize(source)
  } catch {
    throw new HttpError(404, '截图已过期，请重新截图')
  }
  const target = toPhysicalRect(rect, stage, image)
  if (!target) throw new HttpError(400, '选区太小，请重新框选')

  if (!(await ensureExe())) throw new HttpError(503, '截图组件不可用')

  const outId = randomUUID()
  const out = shotPath(dir, outId)
  const resFile = resultPath(dir, outId)
  await unlink(out).catch(() => {})
  await unlink(resFile).catch(() => {})

  await runSnip([
    '--crop',
    '--source', source,
    '--x', String(target.x), '--y', String(target.y),
    '--w', String(target.w), '--h', String(target.h),
    '--out', out,
    '--result', resFile,
  ], FALLBACK_TIMEOUT_MS)

  const result = await waitResult(resFile, 3000, { done: true })
  await unlink(resFile).catch(() => {})
  if (!result?.ok) throw new HttpError(400, result?.error || '裁剪失败')

  await unlink(source).catch(() => {})
  sendJson(res, 200, {
    ok: true,
    id: outId,
    name: stampName(),
    bytes: (await stat(out)).size,
    width: target.w,
    height: target.h,
    url: `${ROUTE_PREFIX}/file?id=${outId}`,
  })
}

async function handleRequest(req, res) {
  if (!isTrusted(req)) return sendJson(res, 403, { ok: false, error: '仅允许本机同源请求' })

  let url
  try {
    url = new URL(req.url || '/', 'http://dsh.invalid')
  } catch {
    return sendJson(res, 400, { ok: false, error: '无效的请求地址' })
  }

  const { pathname } = url
  const id = url.searchParams.get('id') || ''
  const method = req.method || 'GET'

  try {
    if (pathname === `${ROUTE_PREFIX}/status`) {
      if (method !== 'GET') return methodNotAllowed(res, ['GET'])
      return sendJson(res, 200, { ok: true, exe: EXE_PATH, ready: await ensureExe() })
    }
    if (pathname === `${ROUTE_PREFIX}/start`) {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      return await handleStart(req, res)
    }
    if (pathname === `${ROUTE_PREFIX}/grab`) {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      return await handleGrab(req, res)
    }
    if (pathname === `${ROUTE_PREFIX}/crop`) {
      if (method !== 'POST') return methodNotAllowed(res, ['POST'])
      return await handleCrop(req, res)
    }
    if (pathname === `${ROUTE_PREFIX}/preview`) {
      if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: '截图编号无效' })
      if (method === 'GET') return await servePng(res, capPath(resolveShotDir(), id))
      if (method === 'DELETE') {
        await unlink(capPath(resolveShotDir(), id)).catch(() => {})
        return sendJson(res, 200, { ok: true })
      }
      return methodNotAllowed(res, ['GET', 'DELETE'])
    }
    if (pathname === `${ROUTE_PREFIX}/file`) {
      if (!isUuid(id)) return sendJson(res, 400, { ok: false, error: '截图编号无效' })
      if (method === 'GET') return await servePng(res, shotPath(resolveShotDir(), id))
      if (method === 'DELETE') {
        await unlink(shotPath(resolveShotDir(), id)).catch(() => {})
        return sendJson(res, 200, { ok: true })
      }
      return methodNotAllowed(res, ['GET', 'DELETE'])
    }
    return sendJson(res, 404, { ok: false, error: '未知接口' })
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    const message = error instanceof Error ? error.message : String(error)
    if (!(error instanceof HttpError)) console.warn('[dsh-wx-screenshot] 请求失败', error)
    if (res.headersSent) {
      res.destroy()
      return
    }
    return sendJson(res, status, { ok: false, error: message })
  }
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const dir = resolveShotDir()

  ctx.inject(['webServer'], (sctx) => {
    const dispose = sctx.webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: handleRequest,
    })
    sctx.effect(() => dispose, 'dsh-wx-screenshot: 路由')

    // Warm the compiler in the background: the first click then pays nothing.
    sctx.effect(() => {
      void sweep(dir)
      void ensureExe()
    }, 'dsh-wx-screenshot: 初始化')
  })
}
