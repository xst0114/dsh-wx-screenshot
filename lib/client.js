// dsh-wx-screenshot — client half.
//
// Adds a WeChat-style scissors button to the composer's left control group:
// click to start the native full-screen mask; a small caret beside it opens a
// menu with one toggle, "Minimize current window while snipping" (default on).
//
// The native mask (snip.exe) covers the whole desktop and returns a cropped PNG:
// the client only fetches that PNG and attaches it to the composer as a draft,
// silently. If the native mask cannot start, it falls back to a browser-side
// mask that shows a captured frame inside the DSH window.
//
// Client entries register via window.__ModuleLoader__.load({ id, factory }).

window.__ModuleLoader__.load({
  id: 'dsh-wx-screenshot',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/api/wxshot'
    const MINIMIZE_KEY = 'dsh-wx-screenshot:minimize:v1'
    const MAX_INLINE_BYTES = 6 * 1024 * 1024

    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error)
    }

    async function callApi(path, init) {
      let response
      try {
        response = await fetch(path, init)
      } catch (network) {
        throw new Error(`无法连接截图服务：${errorMessage(network)}`)
      }
      let body = {}
      try {
        body = await response.json()
      } catch {
        // fall through to the status-based message
      }
      if (!response.ok) {
        throw new Error(body?.error || `请求失败（HTTP ${response.status}）`)
      }
      // A user cancellation is a valid outcome, not an error. Returning it
      // here keeps it out of the catch block, which otherwise fires the
      // browser-mask fallback and shows a second (non-native) overlay.
      if (body?.ok === false && body?.cancelled) return body
      if (body?.ok === false) {
        throw new Error(body?.error || `请求失败（HTTP ${response.status}）`)
      }
      return body
    }

    function readMinimize() {
      try {
        return window.localStorage.getItem(MINIMIZE_KEY) !== '0'
      } catch {
        return true
      }
    }

    function writeMinimize(value) {
      try {
        window.localStorage.setItem(MINIMIZE_KEY, value ? '1' : '0')
      } catch {
        // Private-mode storage failures leave the in-memory choice in charge.
      }
    }

    /**
     * Attach a returned crop to the composer as a native image draft. The DSH
     * attachment channel renders the card and sends the bytes with the prompt.
     * Beyond a safe inline size we degrade to a generic file attachment.
     */
    async function attachShot(ctx, { sessionId, file, inputActions }) {
      const response = await fetch(`${API}/file?id=${encodeURIComponent(file.id)}`)
      if (!response.ok) throw new Error(`读取截图失败（HTTP ${response.status}）`)
      const blob = await response.blob()

      const downgraded = blob.size > MAX_INLINE_BYTES
      const type = downgraded ? 'application/octet-stream' : 'image/png'
      const upload = new File([blob], file.name || 'screenshot.png', { type })

      const conversation = ctx.conversation
      if (typeof conversation?.createDrafts !== 'function') {
        throw new Error('当前 DSH 缺少附件接口（需要 DSH 0.2 及以上）')
      }
      const actions = resolveInputActions(ctx, sessionId, inputActions)
      if (!actions) throw new Error('无法访问输入框（DSH 版本不兼容）')

      const drafts = conversation.createDrafts(sessionId, [upload])
      try {
        if (!actions.addAttachments(drafts.map((draft) => draft.id))) {
          throw new Error('输入框正忙，请稍后重试')
        }
      } catch (failure) {
        for (const draft of drafts) {
          try {
            conversation.releaseDraftAttachment?.(draft.id)
          } catch {
            // The registry may already be gone with the session.
          }
        }
        throw failure
      }

      void fetch(`${API}/file?id=${encodeURIComponent(file.id)}`, { method: 'DELETE' }).catch(() => {})
      return { downgraded }
    }

    function resolveInputActions(ctx, sessionId, inputActions) {
      if (inputActions && typeof inputActions.addAttachments === 'function') return inputActions
      try {
        return ctx.conversation?.input?.shell?.(sessionId)?.actions
      } catch {
        return undefined
      }
    }

    function deleteCapture(file) {
      if (!file) return
      const route = file.fallback ? 'preview' : 'file'
      void fetch(`${API}/${route}?id=${encodeURIComponent(file.id)}`, { method: 'DELETE' }).catch(() => {})
    }

    const clamp = (min, max, value) => Math.max(min, Math.min(max, value))

    // ── native mask is handled entirely by snip.exe (host). ─────────────────
    // The browser just waits for /start, then attaches the returned PNG.

    // ── browser-side fallback overlay (only when the native mask fails) ─────
    function FallbackOverlay({ shot, onCancel, onDone }) {
      const [loaded, setLoaded] = useState(false)
      const [rect, setRect] = useState(null)
      const [stage, setStage] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight })
      const stageRef = useRef(null)
      const dragRef = useRef(null)

      useEffect(() => {
        const onResize = () => {
          setViewport({ w: window.innerWidth, h: window.innerHeight })
          setRect(null)
          setStage(null)
        }
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [])

      useEffect(() => {
        const root = document.documentElement
        const previous = root.style.overflow
        root.style.overflow = 'hidden'
        return () => { root.style.overflow = previous }
      }, [])

      const scale = Math.max(0.05, Math.min(
        1,
        (viewport.w - 48) / shot.width,
        (viewport.h - 168) / shot.height,
      ))
      const displayWidth = Math.max(1, Math.round(shot.width * scale))
      const displayHeight = Math.max(1, Math.round(shot.height * scale))

      const pointIn = (box, event) => ({
        x: clamp(0, box.width, event.clientX - box.left),
        y: clamp(0, box.height, event.clientY - box.top),
      })

      const onPointerDown = (event) => {
        if (event.button !== 0 || busy || !loaded) return
        const box = stageRef.current?.getBoundingClientRect()
        if (!box || box.width <= 0) return
        const point = pointIn(box, event)
        dragRef.current = { box, x0: point.x, y0: point.y, pointerId: event.pointerId }
        event.currentTarget.setPointerCapture?.(event.pointerId)
        setStage({ w: box.width, h: box.height })
        setRect({ x0: point.x, y0: point.y, x1: point.x, y1: point.y })
        setError('')
      }

      const onPointerMove = (event) => {
        const drag = dragRef.current
        if (!drag) return
        const point = pointIn(drag.box, event)
        setRect({ x0: drag.x0, y0: drag.y0, x1: point.x, y1: point.y })
      }

      const onPointerUp = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        try {
          event.currentTarget.releasePointerCapture?.(event.pointerId)
        } catch {
          // already released
        }
      }

      const normalized = rect
        ? {
            left: Math.min(rect.x0, rect.x1),
            top: Math.min(rect.y0, rect.y1),
            width: Math.abs(rect.x1 - rect.x0),
            height: Math.abs(rect.y1 - rect.y0),
          }
        : null
      const usable = normalized && normalized.width > 2 && normalized.height > 2

      const confirm = useCallback(async () => {
        if (busy || !usable) {
          setError(usable ? '' : '请拖拽框选一个区域')
          return
        }
        const box = stageRef.current?.getBoundingClientRect()
        const stageSize = stage || (box ? { w: box.width, h: box.height } : null)
        if (!stageSize || stageSize.w <= 0) {
          setError('画布不可用，请重试')
          return
        }
        setBusy(true)
        setError('')
        try {
          const file = await callApi(`${API}/crop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              id: shot.id,
              rect: { x: normalized.left, y: normalized.top, w: normalized.width, h: normalized.height },
              stage: { w: stageSize.w, h: stageSize.h },
            }),
          })
          file.fallback = true
          await onDone(file)
        } catch (failure) {
          setError(errorMessage(failure))
          setBusy(false)
        }
      }, [busy, normalized, onDone, shot.id, stage, usable])

      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            if (!busy) onCancel()
          } else if (event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            void confirm()
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [busy, confirm, onCancel])

      return h(
        'div',
        {
          className: 'dsh-wx-overlay',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '截图框选',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: onPointerUp,
        },
        h(
          'div',
          {
            ref: stageRef,
            className: 'dsh-wx-stage',
            style: { width: `${displayWidth}px`, height: `${displayHeight}px` },
          },
          h('img', {
            className: 'dsh-wx-image',
            src: shot.url,
            alt: '屏幕截图预览',
            draggable: false,
            onLoad: () => setLoaded(true),
            onError: () => setError('预览图加载失败，请重新截图'),
          }),
          !loaded && !error ? h('div', { className: 'dsh-wx-loading' }, '正在加载截图…') : null,
          normalized
            ? h('div', {
                className: 'dsh-wx-selection',
                style: {
                  left: `${normalized.left}px`,
                  top: `${normalized.top}px`,
                  width: `${normalized.width}px`,
                  height: `${normalized.height}px`,
                },
              })
            : null,
        ),
        h(
          'div',
          { className: 'dsh-wx-toolbar', onPointerDown: (event) => event.stopPropagation() },
          error
            ? h('span', { className: 'dsh-wx-error' }, error)
            : h('span', { className: 'dsh-wx-hint' }, '拖拽框选 · Enter 确定 · Esc 取消'),
          h('button', { type: 'button', className: 'dsh-wx-btn', onClick: onCancel, disabled: busy }, '取消'),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wx-btn dsh-wx-btn-primary',
              onClick: () => void confirm(),
              disabled: busy || !usable,
            },
            busy ? '处理中…' : '确定',
          ),
        ),
      )
    }

    // ── scissors button + caret menu ────────────────────────────────────────
    function ScissorsButton({ controller, sessionId, inputActions, useInput, input }) {
      const liveInput = typeof useInput === 'function' ? useInput((state) => state) : input
      const [menuOpen, setMenuOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [file, setFile] = useState(null)
      const [fallbackShot, setFallbackShot] = useState(null)
      const [minimize, setMinimize] = useState(readMinimize)
      const [error, setError] = useState('')
      const rootRef = useRef(null)
      // Synchronous guard: React's `busy` state updates asynchronously, so a
      // double-click in the same frame could otherwise launch two snip.exe
      // processes and stack two overlays. This ref flips immediately.
      const runningRef = useRef(false)

      useEffect(() => {
        if (!menuOpen) return undefined
        const onDown = (event) => {
          if (rootRef.current && !rootRef.current.contains(event.target)) setMenuOpen(false)
        }
        document.addEventListener('pointerdown', onDown, true)
        return () => document.removeEventListener('pointerdown', onDown, true)
      }, [menuOpen])

      // Once the native crop arrives, attach it silently and clean up transport.
      useEffect(() => {
        if (!file) return undefined
        Promise.resolve()
          .then(() => finish(file))
          .finally(() => setFile(null))
        return undefined
      }, [file])

      // Only clean up on unmount; a completed crop was already deleted in finish().
      useEffect(() => () => deleteCapture(file), [])

      // Native mask: snip.exe handles the whole interaction; the result is a
      // crop the browser only downloads and attaches.
      const startNative = async () => {
        setMenuOpen(false)
        setError('')
        if (!sessionId || runningRef.current) return
        runningRef.current = true
        setBusy(true)
        try {
          const result = await callApi(`${API}/start`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hideWindow: minimize }),
          })
          if (result?.cancelled) {
            setBusy(false)
            runningRef.current = false
            return
          }
          // Keep the guard held until finish() attaches the crop; the overlay
          // is native and already closed by the time /start resolves.
          setBusy(false)
          setFile(result)
        } catch (nativeError) {
          setBusy(false)
          // Fall back to the browser-side mask so a csc/policy failure is not fatal.
          try {
            const shot = await callApi(`${API}/grab`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ hideWindow: minimize }),
            })
            setFallbackShot(shot)
            // The browser overlay is now waiting for the user; another snip
            // may start after it is dismissed.
            runningRef.current = false
          } catch (fallbackError) {
            runningRef.current = false
            setError(`截图失败：${errorMessage(nativeError)}；回落也失败：${errorMessage(fallbackError)}`)
            window.setTimeout(() => setError(''), 4000)
          }
        }
      }

      const finish = async (result) => {
        setFile(null)
        setFallbackShot(null)
        try {
          const outcome = await attachShot(controller.ctx, { sessionId, file: result, inputActions })
          if (outcome.downgraded) {
            // Silent by design; no toast. The attachment card is the feedback.
          }
        } catch (failure) {
          setError(`未能加入输入框：${errorMessage(failure)}`)
          window.setTimeout(() => setError(''), 4000)
        } finally {
          runningRef.current = false
        }
      }

      const cancelFallback = () => {
        deleteCapture(fallbackShot)
        setFallbackShot(null)
      }

      const disabled = busy || !sessionId || !liveInput || liveInput.phase !== 'plain'

      return h(
        'div',
        { className: 'dsh-wx-control', ref: rootRef },
        h(
          'div',
          { className: 'dsh-wx-button-group' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wx-scissors',
              disabled,
              title: '截图（微信式，可直接发给模型）',
              'aria-label': busy ? '正在截图' : '截图',
              onClick: () => void startNative(),
            },
            h('span', {
              className: 'dsh-wx-scissors-icon',
              'aria-hidden': 'true',
              dangerouslySetInnerHTML: { __html: SCISSORS_SVG },
            }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-wx-caret',
              disabled,
              title: '截图选项',
              'aria-label': '截图选项',
              'aria-haspopup': 'menu',
              'aria-expanded': menuOpen,
              onClick: () => setMenuOpen((open) => !open),
            },
            h('span', { className: 'dsh-wx-caret-icon', 'aria-hidden': 'true' }),
          ),
        ),
        menuOpen
          ? h(
              'div',
              { className: 'dsh-wx-menu', role: 'menu' },
              h(
                'label',
                { className: 'dsh-wx-menu-toggle' },
                h('input', {
                  type: 'checkbox',
                  checked: minimize,
                  onChange: (event) => {
                    const next = event.target.checked
                    setMinimize(next)
                    writeMinimize(next)
                  },
                }),
                h('span', null, '截图时隐藏当前窗口'),
              ),
            )
          : null,
        error ? h('div', { className: 'dsh-wx-error-inline' }, error) : null,
        fallbackShot
          ? h(FallbackOverlay, { shot: fallbackShot, onCancel: cancelFallback, onDone: finish })
          : null,
      )
    }

    // A minimal scissors glyph, WeChat-like: two blades and two finger rings.
    const SCISSORS_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="18" r="2.4"/>' +
      '<line x1="7.7" y1="16.3" x2="18" y2="4"/><line x1="16.3" y1="16.3" x2="6" y2="4"/>' +
      '</svg>'

    const CSS = `
      .dsh-wx-control{position:relative;display:flex;align-items:center;min-width:0}
      .dsh-wx-button-group{display:inline-flex;align-items:center;height:28px;border-radius:14px;overflow:hidden}
      .dsh-wx-button-group:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .dsh-wx-scissors,.dsh-wx-caret{height:28px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
      .dsh-wx-scissors{width:30px}
      .dsh-wx-caret{width:14px;border-left:1px solid var(--dsw-alias-border-l2)}
      .dsh-wx-scissors:disabled,.dsh-wx-caret:disabled{opacity:.55;cursor:default}
      .dsh-wx-scissors-icon{display:inline-flex;line-height:0}
      .dsh-wx-caret-icon{width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid currentColor;transform:translateY(1px)}
      .dsh-wx-menu{position:absolute;bottom:34px;left:0;z-index:60;min-width:210px;padding:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2)}
      .dsh-wx-menu-toggle{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;color:var(--dsw-alias-label-primary);font-size:12px;line-height:16px;cursor:pointer}
      .dsh-wx-menu-toggle input{margin:0}
      .dsh-wx-error-inline{position:absolute;bottom:34px;left:0;z-index:61;max-width:320px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-specific-input-major);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:16px;box-shadow:var(--dsw-shadow-lv2)}
      .dsh-wx-overlay{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.66);display:flex;align-items:center;justify-content:center;user-select:none;cursor:crosshair}
      .dsh-wx-stage{position:relative;background:#000;box-shadow:0 18px 60px rgba(0,0,0,.55);overflow:hidden}
      .dsh-wx-image{display:block;width:100%;height:100%;max-width:none;pointer-events:none}
      .dsh-wx-loading{position:absolute;inset:0;display:grid;place-items:center;color:#fff;font-size:13px;background:rgba(0,0,0,.45);pointer-events:none}
      .dsh-wx-selection{position:absolute;border:1px solid #fff;background:rgba(255,255,255,.08);box-shadow:0 0 0 9999px rgba(0,0,0,.42);pointer-events:none}
      .dsh-wx-toolbar{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:10000;display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2);cursor:default}
      .dsh-wx-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap}
      .dsh-wx-error{color:var(--dsw-alias-state-error-primary);font-size:12px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-wx-btn{min-width:64px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
      .dsh-wx-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
      .dsh-wx-btn:disabled{opacity:.5;cursor:default}
      .dsh-wx-btn-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}
    `

    const inject = ['slots', 'conversation', 'fileUpload']

    function apply(ctx) {
      const controller = { ctx }

      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-wx-screenshot'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-wx-screenshot: 样式')

      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'wx-screenshot-button',
            order: 9800,
          },
          (props) => h(ScissorsButton, { ...props, controller }),
        ),
      )
    }

    const module = { exports: {} }
    module.exports.name = 'dsh-wx-screenshot'
    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})
