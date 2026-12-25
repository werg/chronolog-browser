// SPDX-License-Identifier: MIT
// Pre-page MAIN-world shim ensuring WebGL contexts preserve their drawing buffer
// so toDataURL() / drawImage() captures never emit blank transparent frames on
// WebGL apps (Google Maps, Mapbox GL, Three.js, photo editors, etc.).
(() => {
  if (window.__cbWebglPreserveInstalled) return
  window.__cbWebglPreserveInstalled = true

  const WEBGL_CONTEXT_RE = /^(?:experimental-)?webgl2?$/i

  function patchProto(ctor) {
    if (!ctor || !ctor.prototype || typeof ctor.prototype.getContext !== 'function') return
    const originalGetContext = ctor.prototype.getContext
    if (originalGetContext.__cbWrapped) return

    function wrappedGetContext(type, attributes, ...rest) {
      if (typeof type === 'string' && WEBGL_CONTEXT_RE.test(type)) {
        const merged =
          attributes && typeof attributes === 'object'
            ? { ...attributes, preserveDrawingBuffer: true }
            : { preserveDrawingBuffer: true }
        return originalGetContext.call(this, type, merged, ...rest)
      }
      return originalGetContext.call(this, type, attributes, ...rest)
    }

    wrappedGetContext.__cbWrapped = true
    try {
      Object.defineProperty(ctor.prototype, 'getContext', {
        value: wrappedGetContext,
        writable: true,
        configurable: true,
      })
    } catch {
      ctor.prototype.getContext = wrappedGetContext
    }
  }

  if (typeof HTMLCanvasElement !== 'undefined') {
    patchProto(HTMLCanvasElement)
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    patchProto(OffscreenCanvas)
  }
})()
