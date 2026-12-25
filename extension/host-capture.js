// SPDX-License-Identifier: MIT
// On-demand content script for Extension-Native Tab Hosting (no Playwright required).
// Captures privacy-redacted DOM + inlined same-origin CSS + hybrid WebGL/2D canvas frames
// and dispatches remote guest inputs onto the real hosted tab.
(() => {
  if (window.__cbHostCaptureInstalled) return
  window.__cbHostCaptureInstalled = true

  const SECRET_SELECTOR = [
    'input[type="password" i]',
    '[autocomplete*="cc-" i]',
    '[autocomplete*="-password" i]',
    '[autocomplete="one-time-code" i]',
    '[data-chronolog-redact]',
    '[data-sensitive]',
  ].join(',')

  const BANNER_ATTR = 'data-cb-host-banner'
  const BANNER_SELECTOR = `[${BANNER_ATTR}]`
  const MUTATION_DEBOUNCE_MS = 300
  const INPUT_FOLLOWUP_MS = 120
  const HEARTBEAT_MS = 1500
  const CANVAS_THROTTLE_MS = 500
  const MAX_CANVASES = 4
  const MAX_CANVAS_DATA_BYTES = 256 * 1024
  const MAX_INLINED_CSS_CHARS = 1_500_000

  let active = false
  let allowRemoteSecretTyping = false
  let lastHash = null
  let observer = null
  let debounceTimer = null
  let heartbeatTimer = null
  let bannerEl = null
  let lastCanvasCaptureAt = 0
  let canvasCache = new WeakMap()

  // Fast deterministic 53-bit hash for snapshot deduplication.
  function cyrb53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed
    let h2 = 0x41c6ce57 ^ seed
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i)
      h1 = Math.imul(h1 ^ ch, 2654435761)
      h2 = Math.imul(h2 ^ ch, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
  }

  function isBannerNode(node) {
    if (!node) return false
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
    return Boolean(el && el.closest && el.closest(BANNER_SELECTOR))
  }

  function isSecretElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false
    try {
      return Boolean(el.matches(SECRET_SELECTOR) || el.closest(SECRET_SELECTOR))
    } catch {
      return false
    }
  }

  function resolveAbsoluteUrl(raw, base) {
    if (!raw || typeof raw !== 'string') return raw
    const trimmed = raw.trim()
    if (!trimmed) return raw
    if (/^(?:#|data:|blob:|javascript:|mailto:|tel:|about:)/i.test(trimmed)) return raw
    try {
      return new URL(trimmed, base).href
    } catch {
      return raw
    }
  }

  function resolveSrcset(raw, base) {
    if (!raw || typeof raw !== 'string') return raw
    if (/^\s*data:/i.test(raw)) return raw
    return raw
      .split(',')
      .map(entry => {
        const parts = entry.trim().split(/\s+/)
        if (!parts[0]) return entry
        parts[0] = resolveAbsoluteUrl(parts[0], base)
        return parts.join(' ')
      })
      .join(', ')
  }

  function rewriteCssUrls(cssText, base) {
    if (!cssText || !cssText.includes('url(')) return cssText
    return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, quote, rawUrl) => {
      const cleaned = rawUrl.trim()
      if (!cleaned || /^(?:data:|blob:|https?:|#)/i.test(cleaned)) return match
      const abs = resolveAbsoluteUrl(cleaned, base)
      const q = quote || '"'
      return `url(${q}${abs}${q})`
    })
  }

  function collectInlinedCss(baseURI) {
    const chunks = []
    let total = 0
    for (const sheet of Array.from(document.styleSheets || [])) {
      if (sheet.disabled) continue
      if (sheet.ownerNode && isBannerNode(sheet.ownerNode)) continue
      let rules
      try {
        rules = sheet.cssRules
      } catch {
        // Cross-origin stylesheet (SecurityError) — skip gracefully.
        continue
      }
      if (!rules || !rules.length) continue
      const sheetBase = sheet.href || baseURI
      for (let i = 0; i < rules.length; i++) {
        const text = rewriteCssUrls(rules[i].cssText, sheetBase)
        if (!text) continue
        if (total + text.length + 1 > MAX_INLINED_CSS_CHARS) {
          return chunks.join('\n')
        }
        chunks.push(text)
        total += text.length + 1
      }
    }
    return chunks.join('\n')
  }

  function isCanvasBlankOrTainted(canvas) {
    try {
      const probe = document.createElement('canvas')
      probe.width = 16
      probe.height = 16
      const ctx = probe.getContext('2d', { willReadFrequently: true })
      if (!ctx) return false
      ctx.drawImage(canvas, 0, 0, 16, 16)
      const data = ctx.getImageData(0, 0, 16, 16).data
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 0) return false
      }
      return true
    } catch {
      // Tainted cross-origin canvas or unreadable GPU surface.
      return true
    }
  }

  function encodeCanvasCapped(canvas) {
    const tryEncode = (source) => {
      for (const quality of [0.72, 0.5, 0.35]) {
        let url
        try {
          url = source.toDataURL('image/webp', quality)
        } catch {
          return null
        }
        if (url && url.length <= MAX_CANVAS_DATA_BYTES) return url
        // If browser ignored webp and emitted PNG, no need to retry webp qualities.
        if (url && !url.startsWith('data:image/webp')) break
      }
      try {
        const png = source.toDataURL('image/png')
        if (png && png.length <= MAX_CANVAS_DATA_BYTES) return png
      } catch {
        return null
      }
      return null
    }

    const direct = tryEncode(canvas)
    if (direct) return direct

    // Downscale large canvases to stay within the 256 KB cap.
    const srcW = canvas.width || 1
    const srcH = canvas.height || 1
    for (const maxDim of [960, 640, 400]) {
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH))
      if (scale >= 1 && maxDim === 960) continue
      try {
        const off = document.createElement('canvas')
        off.width = Math.max(1, Math.round(srcW * scale))
        off.height = Math.max(1, Math.round(srcH * scale))
        const ctx = off.getContext('2d')
        if (!ctx) return null
        ctx.drawImage(canvas, 0, 0, off.width, off.height)
        const scaled = tryEncode(off)
        if (scaled) return scaled
      } catch {
        return null
      }
    }
    return null
  }

  function captureCanvasFrames(origCanvases, cloneCanvases, force) {
    const frames = []
    if (!origCanvases.length) return frames

    const now = Date.now()
    const shouldReencode = force || now - lastCanvasCaptureAt >= CANVAS_THROTTLE_MS
    let encodedAny = false

    for (let i = 0; i < origCanvases.length && frames.length < MAX_CANVASES; i++) {
      const orig = origCanvases[i]
      const copy = cloneCanvases[i]
      if (!copy || isBannerNode(orig)) continue
      if (orig.width === 0 || orig.height === 0) continue

      const rect = orig.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) continue
      const cs = window.getComputedStyle(orig)
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue

      let dataUrl = null
      if (!shouldReencode && canvasCache.has(orig)) {
        dataUrl = canvasCache.get(orig)
      } else {
        if (isCanvasBlankOrTainted(orig)) continue
        dataUrl = encodeCanvasCapped(orig)
        if (!dataUrl) continue
        canvasCache.set(orig, dataUrl)
        encodedAny = true
      }

      if (!dataUrl) continue
      const id = `c${frames.length}`
      copy.setAttribute('data-cb-canvas-id', id)
      frames.push({
        id,
        w: Math.round(rect.width) || orig.width,
        h: Math.round(rect.height) || orig.height,
        dataUrl,
      })
    }

    if (encodedAny) lastCanvasCaptureAt = now
    return frames
  }

  function serializeSnapshot({ forceCanvas = false } = {}) {
    const baseURI = document.baseURI || location.href
    const clone = document.documentElement.cloneNode(true)

    // 1. Sync live form controls before removing any nodes so indices match 1-to-1.
    const origInputs = document.querySelectorAll('input, textarea, select')
    const cloneInputs = clone.querySelectorAll('input, textarea, select')
    origInputs.forEach((orig, idx) => {
      const copy = cloneInputs[idx]
      if (!copy) return
      if (isSecretElement(orig)) {
        if (copy instanceof HTMLInputElement || copy.tagName === 'INPUT') {
          copy.setAttribute('value', '')
          copy.removeAttribute('checked')
        } else if (copy instanceof HTMLTextAreaElement || copy.tagName === 'TEXTAREA') {
          copy.textContent = ''
        }
        return
      }
      if (orig instanceof HTMLInputElement) {
        if (orig.type === 'checkbox' || orig.type === 'radio') {
          if (orig.checked) copy.setAttribute('checked', '')
          else copy.removeAttribute('checked')
        } else if (orig.type !== 'file') {
          copy.setAttribute('value', orig.value)
        }
      } else if (orig instanceof HTMLTextAreaElement) {
        copy.textContent = orig.value
      } else if (orig instanceof HTMLSelectElement) {
        Array.from(orig.options).forEach((opt, j) => {
          const cOpt = copy.options?.[j]
          if (!cOpt) return
          if (opt.selected) cOpt.setAttribute('selected', '')
          else cOpt.removeAttribute('selected')
        })
      }
    })

    // 2. Hybrid WebGL / 2D canvas capture before stripping nodes so indices match 1-to-1.
    const origCanvases = document.querySelectorAll('canvas')
    const cloneCanvases = clone.querySelectorAll('canvas')
    const canvasFrames = captureCanvasFrames(origCanvases, cloneCanvases, forceCanvas)

    // 3. Strip our floating host banner, scripts, noscripts, and tracking iframes.
    clone
      .querySelectorAll(
        `${BANNER_SELECTOR}, script, noscript, iframe[src*="doubleclick"], iframe[src*="googlesyndication"]`,
      )
      .forEach(n => n.remove())

    // 4. Final redaction sweep across all secret inputs and marked sensitive elements.
    clone.querySelectorAll(SECRET_SELECTOR).forEach(el => {
      const tag = el.tagName
      if (tag === 'INPUT') {
        el.setAttribute('value', '')
        el.removeAttribute('checked')
      } else if (tag === 'TEXTAREA') {
        el.textContent = ''
      } else {
        if (el.hasAttribute('value')) el.setAttribute('value', '')
        el.textContent = ''
      }
    })

    // 5. Resolve relative href/src/poster/action/srcset attributes against document.baseURI.
    const urlAttrs = ['href', 'src', 'poster', 'action']
    for (const attr of urlAttrs) {
      clone.querySelectorAll(`[${attr}]`).forEach(el => {
        const val = el.getAttribute(attr)
        const abs = resolveAbsoluteUrl(val, baseURI)
        if (abs !== val) el.setAttribute(attr, abs)
      })
    }
    clone.querySelectorAll('[srcset]').forEach(el => {
      const val = el.getAttribute('srcset')
      const abs = resolveSrcset(val, baseURI)
      if (abs !== val) el.setAttribute('srcset', abs)
    })

    // 6. Inline same-origin CSS rules so guests render identically without external fetches.
    const inlinedCss = collectInlinedCss(baseURI)
    if (inlinedCss) {
      const styleEl = document.createElement('style')
      styleEl.setAttribute('data-cb-inlined', '1')
      styleEl.textContent = inlinedCss
      const head = clone.querySelector('head')
      if (head) head.appendChild(styleEl)
      else clone.insertBefore(styleEl, clone.firstChild)
    }

    const html = '<!doctype html>' + clone.outerHTML
    const viewport = { w: window.innerWidth, h: window.innerHeight }
    const scroll = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
    const canvasSig = canvasFrames
      .map(f => `${f.id}:${f.w}x${f.h}:${f.dataUrl.length}:${cyrb53(f.dataUrl)}`)
      .join('|')
    const hash = cyrb53(`${location.href}\0${document.title}\0${scroll.x},${scroll.y}\0${html}\0${canvasSig}`)

    return {
      url: location.href,
      title: document.title,
      html,
      viewport,
      scroll,
      canvasFrames,
      hash,
      ts: Date.now(),
    }
  }

  function pushSnapshot({ force = false } = {}) {
    if (!active && !force) return null
    let snapshot
    try {
      snapshot = serializeSnapshot({ forceCanvas: force })
    } catch {
      return null
    }
    if (!force && snapshot.hash === lastHash) return null
    lastHash = snapshot.hash
    try {
      chrome.runtime.sendMessage({ type: 'cb-host-snapshot', snapshot }, () => {
        void chrome.runtime.lastError
      })
    } catch {
      // Extension context may have reloaded.
    }
    return snapshot
  }

  function scheduleCapture(delay = MUTATION_DEBOUNCE_MS) {
    if (!active) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      pushSnapshot({ force: false })
    }, delay)
  }

  // ---- Remote Input Dispatcher ----

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : el instanceof HTMLSelectElement
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value)
    } else {
      el.value = value
    }
  }

  function emitInputEvents(el, { data = null, inputType = 'insertText' } = {}) {
    try {
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: false,
          composed: true,
          data,
          inputType,
        }),
      )
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    }
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
  }

  function safeQuerySelector(selector) {
    if (!selector || typeof selector !== 'string') return null
    try {
      const el = document.querySelector(selector)
      return el && !isBannerNode(el) ? el : null
    } catch {
      return null
    }
  }

  function resolveAnchor(anchor) {
    if (!anchor) return null
    if (typeof anchor === 'string') return safeQuerySelector(anchor)
    if (typeof anchor !== 'object') return null

    if (anchor.id) {
      const byId = document.getElementById(String(anchor.id))
      if (byId && !isBannerNode(byId)) return byId
    }
    if (anchor.selector || anchor.css) {
      const bySel = safeQuerySelector(anchor.selector || anchor.css)
      if (bySel) return bySel
    }
    if (anchor.testId) {
      const byTestId = safeQuerySelector(`[data-testid="${CSS.escape(String(anchor.testId))}"]`)
      if (byTestId) return byTestId
    }
    if (anchor.name) {
      const tag = anchor.tag ? String(anchor.tag).toLowerCase() : ''
      const byName = safeQuerySelector(`${tag}[name="${CSS.escape(String(anchor.name))}"]`)
      if (byName) return byName
    }
    if (anchor.ariaLabel) {
      const byAria = safeQuerySelector(`[aria-label="${CSS.escape(String(anchor.ariaLabel))}"]`)
      if (byAria) return byAria
    }
    if (anchor.placeholder) {
      const byPh = safeQuerySelector(`[placeholder="${CSS.escape(String(anchor.placeholder))}"]`)
      if (byPh) return byPh
    }
    if (anchor.href) {
      const byHref = safeQuerySelector(`a[href="${CSS.escape(String(anchor.href))}"]`)
      if (byHref) return byHref
    }
    if (anchor.text) {
      const needle = String(anchor.text).trim().toLowerCase()
      if (needle) {
        const sel = anchor.role
          ? `[role="${CSS.escape(String(anchor.role))}"]`
          : anchor.tag
            ? String(anchor.tag).toLowerCase()
            : 'a, button, input, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"]'
        try {
          const matches = Array.from(document.querySelectorAll(sel)).filter(el => {
            if (isBannerNode(el)) return false
            const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase()
            return txt === needle || txt.includes(needle)
          })
          const idx = Number.isInteger(anchor.nth) ? anchor.nth : 0
          if (matches[idx]) return matches[idx]
          if (matches[0]) return matches[0]
        } catch {
          // Ignore invalid selector.
        }
      }
    }
    return null
  }

  function resolvePointTarget(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number' || Number.isNaN(x) || Number.isNaN(y)) {
      return null
    }
    const el = document.elementFromPoint(x, y)
    if (!el || isBannerNode(el)) return null
    return el
  }

  function resolveTarget(input) {
    return resolveAnchor(input.anchor) || resolvePointTarget(input.x, input.y)
  }

  function coordsFor(input, el) {
    if (typeof input.x === 'number' && typeof input.y === 'number') {
      return { clientX: input.x, clientY: input.y }
    }
    if (el && el.getBoundingClientRect) {
      const r = el.getBoundingClientRect()
      return { clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) }
    }
    return { clientX: 0, clientY: 0 }
  }

  function dispatchPointerClick(el, { clientX, clientY, button = 0, detail = 1, type = 'click' }) {
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX,
      clientY,
      button,
      buttons: button === 2 ? 2 : 1,
      detail,
    }
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }))
    }
    el.dispatchEvent(new MouseEvent('mousedown', common))
    if (typeof el.focus === 'function') {
      try {
        el.focus({ preventScroll: true })
      } catch {
        el.focus()
      }
    }
    if (typeof PointerEvent === 'function') {
      el.dispatchEvent(
        new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }),
      )
    }
    el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }))

    if (type === 'contextmenu') {
      el.dispatchEvent(new MouseEvent('contextmenu', { ...common, buttons: 0 }))
    } else if (type === 'dblclick') {
      el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0, detail: 1 }))
      el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0, detail: 2 }))
      el.dispatchEvent(new MouseEvent('dblclick', { ...common, buttons: 0, detail: 2 }))
    } else {
      el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0, detail: 1 }))
    }
  }

  function findScrollableAncestor(el, dx, dy) {
    let cur = el
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const cs = window.getComputedStyle(cur)
      const canY = dy !== 0 && cur.scrollHeight > cur.clientHeight && /(auto|scroll|overlay)/.test(cs.overflowY)
      const canX = dx !== 0 && cur.scrollWidth > cur.clientWidth && /(auto|scroll|overlay)/.test(cs.overflowX)
      if (canY || canX) return cur
      cur = cur.parentElement
    }
    return null
  }

  function dispatchHostInput(input) {
    if (!input || typeof input !== 'object') {
      return { ok: false, reason: 'invalid-input' }
    }
    const kind = String(input.type || '').toLowerCase()

    switch (kind) {
      case 'click':
      case 'dblclick':
      case 'contextmenu': {
        const target = resolveTarget(input)
        if (!target) return { ok: false, reason: 'target-not-found' }
        const { clientX, clientY } = coordsFor(input, target)
        const button = kind === 'contextmenu' ? 2 : typeof input.button === 'number' ? input.button : 0
        dispatchPointerClick(target, { clientX, clientY, button, type: kind })
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: kind }
      }

      case 'type': {
        const target = resolveTarget(input) || document.activeElement
        if (!target || isBannerNode(target)) return { ok: false, reason: 'target-not-found' }
        if (!allowRemoteSecretTyping && isSecretElement(target)) {
          return { ok: false, blocked: true, reason: 'secret-field-blocked' }
        }
        const text = String(input.text ?? input.value ?? '')
        if (typeof target.focus === 'function') target.focus()

        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          const replace = Boolean(input.replace || input.clear)
          let nextVal
          let caretPos
          if (replace) {
            nextVal = text
            caretPos = text.length
          } else {
            const cur = target.value ?? ''
            const start = typeof target.selectionStart === 'number' ? target.selectionStart : cur.length
            const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : cur.length
            nextVal = cur.slice(0, start) + text + cur.slice(end)
            caretPos = start + text.length
          }
          setNativeValue(target, nextVal)
          try {
            target.setSelectionRange(caretPos, caretPos)
          } catch {
            // Input types like email/number do not support setSelectionRange.
          }
          emitInputEvents(target, { data: text, inputType: 'insertText' })
          scheduleCapture(INPUT_FOLLOWUP_MS)
          return { ok: true, handled: 'type' }
        }

        if (target instanceof HTMLSelectElement) {
          setNativeValue(target, text)
          emitInputEvents(target, { data: text, inputType: 'insertReplacementText' })
          scheduleCapture(INPUT_FOLLOWUP_MS)
          return { ok: true, handled: 'type' }
        }

        if (target.isContentEditable) {
          let inserted = false
          try {
            inserted = document.execCommand('insertText', false, text)
          } catch {
            inserted = false
          }
          if (!inserted) {
            target.textContent = (input.replace ? '' : target.textContent || '') + text
            emitInputEvents(target, { data: text, inputType: 'insertText' })
          }
          scheduleCapture(INPUT_FOLLOWUP_MS)
          return { ok: true, handled: 'type' }
        }

        return { ok: false, reason: 'target-not-editable' }
      }

      case 'key': {
        const target = resolveTarget(input) || document.activeElement || document.body
        if (!target || isBannerNode(target)) return { ok: false, reason: 'target-not-found' }
        const key = String(input.key || '')
        if (!key) return { ok: false, reason: 'missing-key' }

        const isEditingKey = key.length === 1 || key === 'Backspace' || key === 'Delete'
        if (!allowRemoteSecretTyping && isEditingKey && isSecretElement(target)) {
          return { ok: false, blocked: true, reason: 'secret-field-blocked' }
        }

        const evtInit = {
          key,
          code: input.code || '',
          ctrlKey: Boolean(input.ctrlKey),
          shiftKey: Boolean(input.shiftKey),
          altKey: Boolean(input.altKey),
          metaKey: Boolean(input.metaKey),
          bubbles: true,
          cancelable: true,
          composed: true,
        }
        const downNotPrevented = target.dispatchEvent(new KeyboardEvent('keydown', evtInit))
        if (key.length === 1 || key === 'Enter') {
          target.dispatchEvent(new KeyboardEvent('keypress', evtInit))
        }

        if (downNotPrevented && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
          const hasMod = evtInit.ctrlKey || evtInit.metaKey || evtInit.altKey
          if (!hasMod && key === 'Backspace') {
            const cur = target.value ?? ''
            const start = typeof target.selectionStart === 'number' ? target.selectionStart : cur.length
            const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : cur.length
            const nextVal = start !== end ? cur.slice(0, start) + cur.slice(end) : cur.slice(0, Math.max(0, start - 1)) + cur.slice(end)
            const pos = start !== end ? start : Math.max(0, start - 1)
            setNativeValue(target, nextVal)
            try { target.setSelectionRange(pos, pos) } catch {}
            emitInputEvents(target, { data: null, inputType: 'deleteContentBackward' })
          } else if (!hasMod && key === 'Delete') {
            const cur = target.value ?? ''
            const start = typeof target.selectionStart === 'number' ? target.selectionStart : cur.length
            const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : cur.length
            const nextVal = start !== end ? cur.slice(0, start) + cur.slice(end) : cur.slice(0, start) + cur.slice(end + 1)
            setNativeValue(target, nextVal)
            try { target.setSelectionRange(start, start) } catch {}
            emitInputEvents(target, { data: null, inputType: 'deleteContentForward' })
          } else if (!hasMod && key.length === 1) {
            const cur = target.value ?? ''
            const start = typeof target.selectionStart === 'number' ? target.selectionStart : cur.length
            const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : cur.length
            const nextVal = cur.slice(0, start) + key + cur.slice(end)
            setNativeValue(target, nextVal)
            try { target.setSelectionRange(start + 1, start + 1) } catch {}
            emitInputEvents(target, { data: key, inputType: 'insertText' })
          } else if (!hasMod && key === 'Enter' && target instanceof HTMLInputElement && target.form) {
            if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit()
            else target.form.submit()
          }
        }

        target.dispatchEvent(new KeyboardEvent('keyup', evtInit))
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: 'key' }
      }

      case 'wheel': {
        const dx = Number(input.deltaX ?? input.dx ?? 0) || 0
        const dy = Number(input.deltaY ?? input.dy ?? 0) || 0
        const target = resolveTarget(input) || document.scrollingElement || document.documentElement
        const { clientX, clientY } = coordsFor(input, target)
        const notPrevented = target.dispatchEvent(
          new WheelEvent('wheel', {
            deltaX: dx,
            deltaY: dy,
            deltaMode: 0,
            clientX,
            clientY,
            bubbles: true,
            cancelable: true,
            composed: true,
          }),
        )
        if (notPrevented) {
          const scroller = findScrollableAncestor(target, dx, dy)
          if (scroller) scroller.scrollBy(dx, dy)
          else window.scrollBy(dx, dy)
        }
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: 'wheel' }
      }

      case 'scroll': {
        const anchorTarget = resolveAnchor(input.anchor)
        if (anchorTarget) {
          if (typeof input.deltaX === 'number' || typeof input.deltaY === 'number') {
            anchorTarget.scrollBy(Number(input.deltaX) || 0, Number(input.deltaY) || 0)
          } else {
            if (typeof input.x === 'number') anchorTarget.scrollLeft = input.x
            if (typeof input.y === 'number') anchorTarget.scrollTop = input.y
          }
        } else if (typeof input.deltaX === 'number' || typeof input.deltaY === 'number') {
          window.scrollBy(Number(input.deltaX) || 0, Number(input.deltaY) || 0)
        } else {
          const left = typeof input.x === 'number' ? input.x : typeof input.scrollX === 'number' ? input.scrollX : window.scrollX
          const top = typeof input.y === 'number' ? input.y : typeof input.scrollY === 'number' ? input.scrollY : window.scrollY
          window.scrollTo({ left, top, behavior: 'auto' })
        }
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: 'scroll' }
      }

      case 'navigate': {
        const rawUrl = String(input.url || '').trim()
        if (!/^https?:\/\//i.test(rawUrl)) {
          return { ok: false, blocked: true, reason: 'disallowed-url-scheme' }
        }
        window.location.assign(rawUrl)
        return { ok: true, handled: 'navigate' }
      }

      case 'back': {
        window.history.back()
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: 'back' }
      }

      case 'forward': {
        window.history.forward()
        scheduleCapture(INPUT_FOLLOWUP_MS)
        return { ok: true, handled: 'forward' }
      }

      default:
        return { ok: false, reason: `unsupported-input:${kind}` }
    }
  }

  // ---- Floating Pill Banner ----

  function mountBanner() {
    if (bannerEl && bannerEl.isConnected) return
    const host = document.createElement('div')
    host.setAttribute(BANNER_ATTR, '1')
    host.style.cssText =
      'position:fixed !important;bottom:16px !important;right:16px !important;z-index:2147483647 !important;pointer-events:auto !important;'

    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = `
      <style>
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          padding: 7px 12px;
          border-radius: 999px;
          background: rgba(15, 27, 30, 0.92);
          color: #f4f7f7;
          font: 500 12px/1 system-ui, -apple-system, sans-serif;
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.12);
          backdrop-filter: blur(8px);
          user-select: none;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #2bd576;
          box-shadow: 0 0 0 0 rgba(43, 213, 118, 0.7);
          animation: cb-pulse 1.8s infinite;
        }
        @keyframes cb-pulse {
          0% { box-shadow: 0 0 0 0 rgba(43, 213, 118, 0.7); }
          70% { box-shadow: 0 0 0 7px rgba(43, 213, 118, 0); }
          100% { box-shadow: 0 0 0 0 rgba(43, 213, 118, 0); }
        }
        .sep { opacity: 0.45; }
        button {
          all: unset;
          cursor: pointer;
          color: #ff9b9b;
          font-weight: 600;
          padding: 2px 4px;
          border-radius: 4px;
        }
        button:hover {
          background: rgba(255, 155, 155, 0.16);
          color: #ffd0d0;
        }
      </style>
      <div class="pill" role="status" aria-live="polite">
        <span class="dot" aria-hidden="true"></span>
        <span>Sharing tab live</span>
        <span class="sep" aria-hidden="true">·</span>
        <button type="button" id="cb-stop">Stop</button>
      </div>
    `
    shadow.getElementById('cb-stop').addEventListener('click', (e) => {
      e.stopPropagation()
      stopHosting()
      try {
        chrome.runtime.sendMessage({ type: 'cb-ext-host-stop-self' }, () => {
          void chrome.runtime.lastError
        })
      } catch {
        // Ignore if background is unavailable.
      }
    })
    ;(document.documentElement || document.body).appendChild(host)
    bannerEl = host
  }

  function unmountBanner() {
    if (bannerEl) {
      bannerEl.remove()
      bannerEl = null
    }
    document.querySelectorAll(BANNER_SELECTOR).forEach(n => n.remove())
  }

  // ---- Lifecycle ----

  const onScroll = () => scheduleCapture(MUTATION_DEBOUNCE_MS)
  const onFormChange = (e) => {
    if (isBannerNode(e.target)) return
    scheduleCapture(250)
  }
  const onNavChange = () => scheduleCapture(150)

  function startHosting(options = {}) {
    allowRemoteSecretTyping = Boolean(options.allowRemoteSecretTyping)
    if (active) {
      mountBanner()
      pushSnapshot({ force: true })
      return
    }
    active = true
    lastHash = null
    lastCanvasCaptureAt = 0
    canvasCache = new WeakMap()

    mountBanner()

    observer = new MutationObserver((mutations) => {
      const relevant = mutations.some(m => !isBannerNode(m.target))
      if (relevant) scheduleCapture(MUTATION_DEBOUNCE_MS)
    })
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })

    window.addEventListener('scroll', onScroll, { passive: true, capture: true })
    window.addEventListener('resize', onScroll, { passive: true })
    window.addEventListener('input', onFormChange, { capture: true })
    window.addEventListener('change', onFormChange, { capture: true })
    window.addEventListener('popstate', onNavChange)
    window.addEventListener('hashchange', onNavChange)

    heartbeatTimer = setInterval(() => {
      pushSnapshot({ force: false })
    }, HEARTBEAT_MS)

    pushSnapshot({ force: true })
  }

  function stopHosting() {
    active = false
    lastHash = null
    if (observer) {
      observer.disconnect()
      observer = null
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    window.removeEventListener('scroll', onScroll, { capture: true })
    window.removeEventListener('resize', onScroll)
    window.removeEventListener('input', onFormChange, { capture: true })
    window.removeEventListener('change', onFormChange, { capture: true })
    window.removeEventListener('popstate', onNavChange)
    window.removeEventListener('hashchange', onNavChange)
    unmountBanner()
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false
    switch (msg.type) {
      case 'cb-host-start':
        startHosting(msg.options || msg)
        sendResponse({ ok: true, active: true })
        return false
      case 'cb-host-stop':
        stopHosting()
        sendResponse({ ok: true, active: false })
        return false
      case 'cb-host-input': {
        const result = dispatchHostInput(msg.input)
        sendResponse(result)
        return false
      }
      case 'cb-host-capture-now': {
        const snapshot = pushSnapshot({ force: msg.force !== false })
        sendResponse({ ok: true, snapshot })
        return false
      }
      case 'cb-host-status':
        sendResponse({ ok: true, active })
        return false
      default:
        return false
    }
  })
})()
